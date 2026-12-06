#import <AVFoundation/AVFoundation.h>
#import <Foundation/Foundation.h>
#import <UIKit/UIKit.h>
#import <stdint.h>

typedef void (*HGMediaActionCallback)(const char *action);

static NSObject *gMediaLock = nil;
static NSObject *gAudioSessionOpLock = nil;
static dispatch_queue_t gAudioQueue = nil;
static HGMediaActionCallback gCallback = NULL;
static NSArray<id<NSObject>> *gObservers = nil;

static BOOL gSessionActive = NO;
static BOOL gPlaying = NO;
static BOOL gBackgroundPlay = NO;
static BOOL gInterruptedWhilePlaying = NO;
static BOOL gAudioDesiredActive = NO;
static BOOL gAudioNeedsReassert = NO;
static BOOL gAppliedAudioActive = NO;
static CFAbsoluteTime gLastPlayingAt = 0;
static uint64_t gBgTransitionGen = 0;
// UIBackgroundTaskInvalid is an extern const on iOS SDKs (not a C compile-time constant);
// initialize to 0 at file scope and set to UIBackgroundTaskInvalid in hg_ensure_initialized().
static UIBackgroundTaskIdentifier gBgTaskId = 0;

// Grace window (seconds) so if WKWebView pauses <video> during resign-active
// right before UIApplicationDidEnterBackgroundNotification, opt-in background
// audio still qualifies for a guarded resume (JS also checks explicit play intent).
static const CFTimeInterval kRecentPlayingWindowSec = 2.0;

// Short delay after entering background so WKWebView's own background auto-pause
// fires first before we ask JS to resume audio-only playback.
static const int64_t kBgResumeDelayMs = 150;

// Upper bound for the short background task keeping JS awake across the
// foreground-to-background audio handoff.
static const int64_t kBgTaskMaxDurationMs = 1500;

static void hg_ensure_initialized(void) {
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        gMediaLock = [[NSObject alloc] init];
        gAudioSessionOpLock = [[NSObject alloc] init];
        gAudioQueue = dispatch_queue_create("com.hghubx.ios.audio-session", DISPATCH_QUEUE_SERIAL);
        gBgTaskId = UIBackgroundTaskInvalid;
    });
}

// `action` must be a static C string literal ("play", "pause", "bg_resume").
static void hg_emit_action(const char *action) {
    if (action == NULL || gMediaLock == nil) {
        return;
    }
    HGMediaActionCallback cb = NULL;
    @synchronized(gMediaLock) {
        cb = gCallback;
    }
    if (cb == NULL) {
        return;
    }
    dispatch_async(dispatch_get_main_queue(), ^{
        cb(action);
    });
}

static void hg_end_background_task(void) {
    if (gMediaLock == nil) {
        return;
    }
    UIBackgroundTaskIdentifier taskId = UIBackgroundTaskInvalid;
    @synchronized(gMediaLock) {
        taskId = gBgTaskId;
        gBgTaskId = UIBackgroundTaskInvalid;
    }
    if (taskId == UIBackgroundTaskInvalid) {
        return;
    }
    void (^finish)(void) = ^{
        @try {
            [[UIApplication sharedApplication] endBackgroundTask:taskId];
        } @catch (NSException *exception) {
            (void)exception;
        }
    };
    if ([NSThread isMainThread]) {
        finish();
    } else {
        dispatch_async(dispatch_get_main_queue(), finish);
    }
}

static void hg_activate_audio_session_locked(void) {
    @try {
        AVAudioSession *session = [AVAudioSession sharedInstance];
        if (session == nil) {
            return;
        }
        NSError *err = nil;
        // Exclusive playback category (without MixWithOthers) so Control Center,
        // Lockscreen, and Dynamic Island Now Playing claim this session and
        // background audio continues cleanly when opted in.
        [session setCategory:AVAudioSessionCategoryPlayback
                        mode:AVAudioSessionModeMoviePlayback
                     options:(AVAudioSessionCategoryOptions)0
                       error:&err];
        err = nil;
        if ([session setActive:YES error:&err]) {
            gAppliedAudioActive = YES;
        }
    } @catch (NSException *exception) {
        (void)exception;
    }
}

static void hg_deactivate_audio_session_locked(void) {
    @try {
        AVAudioSession *session = [AVAudioSession sharedInstance];
        if (session == nil) {
            return;
        }
        NSError *err = nil;
        [session setActive:NO
               withOptions:AVAudioSessionSetActiveOptionNotifyOthersOnDeactivation
                     error:&err];
        gAppliedAudioActive = NO;
    } @catch (NSException *exception) {
        (void)exception;
    }
}

static void hg_apply_desired_audio_session(void) {
    if (gMediaLock == nil || gAudioSessionOpLock == nil) {
        return;
    }
    BOOL wantActive = NO;
    BOOL needReassert = NO;
    @synchronized(gMediaLock) {
        wantActive = gAudioDesiredActive;
        needReassert = gAudioNeedsReassert;
        gAudioNeedsReassert = NO;
    }
    @synchronized(gAudioSessionOpLock) {
        if (wantActive) {
            if (!gAppliedAudioActive || needReassert) {
                hg_activate_audio_session_locked();
            }
        } else if (gAppliedAudioActive) {
            hg_deactivate_audio_session_locked();
        }
    }
}

static void hg_schedule_audio_session_sync(void) {
    if (gAudioQueue == nil) {
        return;
    }
    dispatch_async(gAudioQueue, ^{
        hg_apply_desired_audio_session();
    });
}

static void hg_handle_interruption(NSNotification *note) {
    NSDictionary *info = note.userInfo;
    if (info == nil) {
        return;
    }
    NSNumber *typeNum = info[AVAudioSessionInterruptionTypeKey];
    if (![typeNum isKindOfClass:[NSNumber class]]) {
        return;
    }
    AVAudioSessionInterruptionType type =
        (AVAudioSessionInterruptionType)[typeNum unsignedIntegerValue];
    if (type == AVAudioSessionInterruptionTypeBegan) {
        BOOL shouldPause = NO;
        @synchronized(gMediaLock) {
            gBgTransitionGen += 1;
            if (gSessionActive && gPlaying) {
                gInterruptedWhilePlaying = YES;
                gPlaying = NO;
                shouldPause = YES;
            } else {
                gInterruptedWhilePlaying = NO;
            }
        }
        hg_end_background_task();
        if (shouldPause) {
            hg_emit_action("pause");
        }
    } else if (type == AVAudioSessionInterruptionTypeEnded) {
        NSNumber *optNum = info[AVAudioSessionInterruptionOptionKey];
        AVAudioSessionInterruptionOptions opts =
            [optNum isKindOfClass:[NSNumber class]]
                ? (AVAudioSessionInterruptionOptions)[optNum unsignedIntegerValue]
                : 0;
        BOOL shouldResume = NO;
        @synchronized(gMediaLock) {
            if (gSessionActive && gInterruptedWhilePlaying
                && (opts & AVAudioSessionInterruptionOptionShouldResume) != 0) {
                shouldResume = YES;
                gAudioDesiredActive = YES;
                gAudioNeedsReassert = YES;
            }
            gInterruptedWhilePlaying = NO;
        }
        if (shouldResume && gAudioQueue != nil) {
            dispatch_async(gAudioQueue, ^{
                hg_apply_desired_audio_session();
                hg_emit_action("play");
            });
        }
    }
}

static void hg_handle_route_change(NSNotification *note) {
    NSDictionary *info = note.userInfo;
    if (info == nil) {
        return;
    }
    NSNumber *reasonNum = info[AVAudioSessionRouteChangeReasonKey];
    if (![reasonNum isKindOfClass:[NSNumber class]]) {
        return;
    }
    AVAudioSessionRouteChangeReason reason =
        (AVAudioSessionRouteChangeReason)[reasonNum unsignedIntegerValue];
    if (reason == AVAudioSessionRouteChangeReasonOldDeviceUnavailable) {
        BOOL shouldPause = NO;
        @synchronized(gMediaLock) {
            gBgTransitionGen += 1;
            gInterruptedWhilePlaying = NO;
            if (gSessionActive && gPlaying) {
                gPlaying = NO;
                shouldPause = YES;
            }
        }
        hg_end_background_task();
        if (shouldPause) {
            hg_emit_action("pause");
        }
    }
}

static void hg_handle_media_services_reset(void) {
    BOOL shouldReactivate = NO;
    @synchronized(gMediaLock) {
        shouldReactivate = gSessionActive && (gPlaying || gBackgroundPlay);
        if (shouldReactivate) {
            gAudioDesiredActive = YES;
            gAudioNeedsReassert = YES;
        }
    }
    if (shouldReactivate) {
        hg_schedule_audio_session_sync();
    }
}

static void hg_handle_did_enter_background(void) {
    BOOL shouldKeepBgAudio = NO;
    uint64_t gen = 0;
    @synchronized(gMediaLock) {
        CFAbsoluteTime now = CFAbsoluteTimeGetCurrent();
        BOOL recentlyPlaying =
            gPlaying || (gLastPlayingAt > 0 && (now - gLastPlayingAt) <= kRecentPlayingWindowSec);
        shouldKeepBgAudio =
            gSessionActive && gBackgroundPlay && !gInterruptedWhilePlaying && recentlyPlaying;
        if (shouldKeepBgAudio) {
            gBgTransitionGen += 1;
            gen = gBgTransitionGen;
            gAudioDesiredActive = YES;
            gAudioNeedsReassert = NO;
        }
    }
    if (!shouldKeepBgAudio) {
        return;
    }

    // Re-assert AVAudioSession synchronously before applicationDidEnterBackground returns
    // so iOS preserves background audio eligibility under UIBackgroundModes=audio.
    @synchronized(gAudioSessionOpLock) {
        hg_activate_audio_session_locked();
    }

    hg_end_background_task();
    UIBackgroundTaskIdentifier taskId = UIBackgroundTaskInvalid;
    @try {
        taskId = [[UIApplication sharedApplication]
            beginBackgroundTaskWithName:@"hghubx.bg-audio-resume"
                      expirationHandler:^{
                          hg_end_background_task();
                      }];
    } @catch (NSException *exception) {
        (void)exception;
    }
    if (taskId != UIBackgroundTaskInvalid) {
        BOOL superseded = NO;
        @synchronized(gMediaLock) {
            if (gBgTransitionGen == gen) {
                gBgTaskId = taskId;
            } else {
                superseded = YES;
            }
        }
        if (superseded) {
            @try {
                [[UIApplication sharedApplication] endBackgroundTask:taskId];
            } @catch (NSException *exception) {
                (void)exception;
            }
        }
    }

    // WKWebView frequently auto-pauses <video> upon backgrounding even with an active
    // AVAudioSession. Emit a single guarded "bg_resume" check; JS only resumes if
    // backgroundPlay is ON, document is hidden, and the user did NOT explicitly pause.
    dispatch_after(
        dispatch_time(DISPATCH_TIME_NOW, kBgResumeDelayMs * (int64_t)NSEC_PER_MSEC),
        dispatch_get_main_queue(),
        ^{
            BOOL stillEligible = NO;
            @synchronized(gMediaLock) {
                stillEligible = (gBgTransitionGen == gen)
                    && gSessionActive
                    && gBackgroundPlay
                    && !gInterruptedWhilePlaying;
            }
            if (stillEligible) {
                hg_emit_action("bg_resume");
            }
        }
    );

    dispatch_after(
        dispatch_time(DISPATCH_TIME_NOW, kBgTaskMaxDurationMs * (int64_t)NSEC_PER_MSEC),
        dispatch_get_main_queue(),
        ^{
            BOOL sameGen = NO;
            @synchronized(gMediaLock) {
                sameGen = (gBgTransitionGen == gen);
            }
            if (sameGen) {
                hg_end_background_task();
            }
        }
    );
}

static void hg_handle_will_enter_foreground(void) {
    BOOL shouldEnsureActive = NO;
    @synchronized(gMediaLock) {
        gBgTransitionGen += 1;
        if (gSessionActive && gPlaying) {
            gAudioDesiredActive = YES;
            gAudioNeedsReassert = YES;
            shouldEnsureActive = YES;
        }
    }
    hg_end_background_task();
    if (shouldEnsureActive) {
        hg_schedule_audio_session_sync();
    }
}

void hghubx_ios_media_install_callback(HGMediaActionCallback cb) {
    hg_ensure_initialized();
    @synchronized(gMediaLock) {
        gCallback = cb;
    }

    static dispatch_once_t observerOnce;
    dispatch_once(&observerOnce, ^{
        NSNotificationCenter *nc = [NSNotificationCenter defaultCenter];
        AVAudioSession *session = [AVAudioSession sharedInstance];
        id<NSObject> obsInterruption = [nc addObserverForName:AVAudioSessionInterruptionNotification
                                                       object:session
                                                        queue:nil
                                                   usingBlock:^(NSNotification *note) {
                                                       hg_handle_interruption(note);
                                                   }];
        id<NSObject> obsRoute = [nc addObserverForName:AVAudioSessionRouteChangeNotification
                                                object:session
                                                 queue:nil
                                            usingBlock:^(NSNotification *note) {
                                                hg_handle_route_change(note);
                                            }];
        id<NSObject> obsReset = [nc addObserverForName:AVAudioSessionMediaServicesWereResetNotification
                                                object:session
                                                 queue:nil
                                            usingBlock:^(NSNotification *note) {
                                                (void)note;
                                                hg_handle_media_services_reset();
                                            }];
        id<NSObject> obsDidBg = [nc addObserverForName:UIApplicationDidEnterBackgroundNotification
                                                object:nil
                                                 queue:nil
                                            usingBlock:^(NSNotification *note) {
                                                (void)note;
                                                hg_handle_did_enter_background();
                                            }];
        id<NSObject> obsWillFg = [nc addObserverForName:UIApplicationWillEnterForegroundNotification
                                                 object:nil
                                                  queue:nil
                                             usingBlock:^(NSNotification *note) {
                                                 (void)note;
                                                 hg_handle_will_enter_foreground();
                                             }];
        gObservers = @[obsInterruption, obsRoute, obsReset, obsDidBg, obsWillFg];
    });
}

void hghubx_ios_media_sync(int playing, int background_play) {
    hg_ensure_initialized();
    BOOL isPlaying = (playing != 0);
    BOOL isBg = (background_play != 0);
    BOOL shouldSchedule = NO;
    BOOL shouldEndBgTask = NO;

    @synchronized(gMediaLock) {
        gBackgroundPlay = isBg;
        gPlaying = isPlaying;
        if (isPlaying) {
            gSessionActive = YES;
            gInterruptedWhilePlaying = NO;
            gLastPlayingAt = CFAbsoluteTimeGetCurrent();
            gAudioDesiredActive = YES;
            gAudioNeedsReassert = YES;
            shouldSchedule = YES;
            shouldEndBgTask = (gBgTaskId != UIBackgroundTaskInvalid);
        } else if (gSessionActive && isBg) {
            // Keep the audio session active while an opt-in background session is paused
            // so Lockscreen / Control Center play controls can resume cleanly, and
            // preserve gInterruptedWhilePlaying across our own interruption-triggered pause.
            gAudioDesiredActive = YES;
        }
    }

    if (shouldEndBgTask) {
        hg_end_background_task();
    }
    if (shouldSchedule) {
        hg_schedule_audio_session_sync();
    }
}

void hghubx_ios_media_clear(void) {
    hg_ensure_initialized();
    @synchronized(gMediaLock) {
        gSessionActive = NO;
        gPlaying = NO;
        gBackgroundPlay = NO;
        gInterruptedWhilePlaying = NO;
        gLastPlayingAt = 0;
        gBgTransitionGen += 1;
        gAudioDesiredActive = NO;
        gAudioNeedsReassert = NO;
    }
    hg_end_background_task();
    hg_schedule_audio_session_sync();
}
