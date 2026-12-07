#import <Foundation/Foundation.h>
#import <UIKit/UIKit.h>
#import <WebKit/WebKit.h>

typedef void (*hghubx_ios_bf_cb)(void *ctx, const char *result_json_utf8);

static BOOL hg_bf_is_blocked_host(NSString *rawHost) {
    if (rawHost.length == 0) return YES;
    NSString *host = [[rawHost lowercaseString] stringByTrimmingCharactersInSet:[NSCharacterSet characterSetWithCharactersInString:@"."]];
    if (host.length == 0) return YES;
    if ([host isEqualToString:@"localhost"] ||
        [host hasSuffix:@".localhost"] ||
        [host isEqualToString:@"local"] ||
        [host hasSuffix:@".local"] ||
        [host isEqualToString:@"internal"] ||
        [host hasSuffix:@".internal"] ||
        [host isEqualToString:@"home.arpa"] ||
        [host hasSuffix:@".home.arpa"] ||
        [host containsString:@":"]) {
        return YES;
    }
    NSArray<NSString *> *parts = [host componentsSeparatedByString:@"."];
    if (parts.count == 4) {
        BOOL allDigits = YES;
        int octets[4] = {0, 0, 0, 0};
        for (NSUInteger i = 0; i < 4; i++) {
            NSString *p = parts[i];
            if (p.length == 0 || p.length > 3) { allDigits = NO; break; }
            for (NSUInteger j = 0; j < p.length; j++) {
                unichar ch = [p characterAtIndex:j];
                if (ch < '0' || ch > '9') { allDigits = NO; break; }
            }
            if (!allDigits) break;
            octets[i] = [p intValue];
            if (octets[i] < 0 || octets[i] > 255) return YES;
        }
        if (allDigits) {
            if (octets[0] == 198 && (octets[1] == 18 || octets[1] == 19)) return NO;
            if (octets[0] == 0 || octets[0] == 10 || octets[0] == 127) return YES;
            if (octets[0] == 169 && octets[1] == 254) return YES;
            if (octets[0] == 172 && octets[1] >= 16 && octets[1] <= 31) return YES;
            if (octets[0] == 192 && octets[1] == 168) return YES;
            if (octets[0] == 100 && octets[1] >= 64 && octets[1] <= 127) return YES;
            if (octets[0] >= 224) return YES;
        }
    }
    return NO;
}

static BOOL hg_bf_origin_matches(NSURL *target, NSString *entry) {
    NSString *trimmed = [entry stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
    while ([trimmed hasSuffix:@"/"]) {
        trimmed = [trimmed substringToIndex:trimmed.length - 1];
    }
    if (trimmed.length == 0) return NO;
    NSString *lowerEntry = [trimmed lowercaseString];
    NSString *host = [[target.host ?: @"" lowercaseString] stringByTrimmingCharactersInSet:[NSCharacterSet characterSetWithCharactersInString:@"."]];
    if (host.length == 0) return NO;
    if ([lowerEntry hasPrefix:@"https://*."]) {
        if (target.port != nil && [target.port intValue] != 443) return NO;
        NSString *baseDomain = [[lowerEntry substringFromIndex:10] stringByTrimmingCharactersInSet:[NSCharacterSet characterSetWithCharactersInString:@"."]];
        if (baseDomain.length == 0) return NO;
        NSString *suffix = [@"." stringByAppendingString:baseDomain];
        if (host.length <= suffix.length || ![host hasSuffix:suffix]) return NO;
        NSString *sub = [host substringToIndex:host.length - suffix.length];
        return sub.length > 0 && ![sub hasPrefix:@"."] && ![sub hasSuffix:@"."];
    }
    NSURL *allowed = [NSURL URLWithString:trimmed];
    if (allowed == nil || allowed.host == nil) return NO;
    if (![[allowed.scheme ?: @"" lowercaseString] isEqualToString:@"https"]) return NO;
    NSString *allowedHost = [[allowed.host lowercaseString] stringByTrimmingCharactersInSet:[NSCharacterSet characterSetWithCharactersInString:@"."]];
    if (![host isEqualToString:allowedHost]) return NO;
    int targetPort = target.port ? [target.port intValue] : 443;
    int allowedPort = allowed.port ? [allowed.port intValue] : 443;
    return targetPort == allowedPort;
}

static BOOL hg_bf_url_allowed(NSURL *url, NSArray<NSString *> *allowedOrigins, BOOL isMainFrame) {
    if (url == nil) return NO;
    NSString *abs = url.absoluteString ?: @"";
    if ([abs isEqualToString:@"about:blank"]) return YES;
    if (![[url.scheme ?: @"" lowercaseString] isEqualToString:@"https"]) return NO;
    if (url.user != nil || url.password != nil) return NO;
    if (hg_bf_is_blocked_host(url.host)) return NO;
    NSString *lowerHost = [url.host lowercaseString];
    if (!isMainFrame && [lowerHost isEqualToString:@"challenges.cloudflare.com"] && (url.port == nil || [url.port intValue] == 443)) {
        return YES;
    }
    for (NSString *entry in allowedOrigins) {
        if (hg_bf_origin_matches(url, entry)) return YES;
    }
    return NO;
}

static BOOL hg_bf_looks_like_challenge(NSInteger status, NSString *title, NSString *html) {
    NSString *t = [[title ?: @"" stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]] lowercaseString];
    if ([t containsString:@"just a moment"] ||
        [t containsString:@"attention required"] ||
        [t containsString:@"checking your browser"] ||
        [t containsString:@"请稍候"] ||
        [t containsString:@"安全检查"] ||
        [t containsString:@"ddos-guard"]) {
        return YES;
    }
    NSString *slice = html.length > 32768 ? [html substringToIndex:32768] : (html ?: @"");
    NSString *h = [slice lowercaseString];
    if ([h containsString:@"__cf_chl_opt"] ||
        [h containsString:@"cf-browser-verification"] ||
        [h containsString:@"cf_chl_prog"] ||
        [h containsString:@"cdn-cgi/challenge-platform"] ||
        [h containsString:@"challenges.cloudflare.com/turnstile"] ||
        [h containsString:@"id=\"challenge-running\""] ||
        [h containsString:@"id=\"challenge-stage\""] ||
        [h containsString:@"id=\"cf-challenge-running\""]) {
        return YES;
    }
    if ((status == 403 || status == 429 || status == 503) &&
        ([h containsString:@"verify you are human"] ||
         [h containsString:@"enable javascript and cookies to continue"] ||
         [h containsString:@"cf-turnstile"] ||
         [h containsString:@"h-captcha"] ||
         [h containsString:@"g-recaptcha"])) {
        return YES;
    }
    return NO;
}

static UIWindow *hg_bf_key_window(void) {
    UIWindow *target = nil;
    for (UIScene *scene in [UIApplication sharedApplication].connectedScenes) {
        if (![scene isKindOfClass:[UIWindowScene class]]) continue;
        UIWindowScene *ws = (UIWindowScene *)scene;
        if (ws.activationState != UISceneActivationStateForegroundActive &&
            ws.activationState != UISceneActivationStateForegroundInactive) {
            continue;
        }
        for (UIWindow *win in ws.windows) {
            if (win.isKeyWindow) return win;
            if (target == nil && !win.isHidden) target = win;
        }
    }
    return target;
}

static UIViewController *hg_bf_top_presenter(void) {
    UIWindow *win = hg_bf_key_window();
    UIViewController *vc = win.rootViewController;
    while (vc.presentedViewController != nil && !vc.presentedViewController.isBeingDismissed) {
        vc = vc.presentedViewController;
    }
    return vc;
}

@interface HGBrowserFetchModalController : UIViewController
@property (nonatomic, copy) NSString *barTitle;
@property (nonatomic, strong) WKWebView *hostedWebView;
@property (nonatomic, copy) void (^onUserClose)(void);
@property (nonatomic, strong) UIView *contentSlot;
@end

@implementation HGBrowserFetchModalController

- (UIStatusBarStyle)preferredStatusBarStyle {
    return UIStatusBarStyleLightContent;
}

- (void)viewDidLoad {
    [super viewDidLoad];
    self.view.backgroundColor = [UIColor colorWithRed:0.07 green:0.08 blue:0.11 alpha:1.0];

    UIView *topBar = [[UIView alloc] init];
    topBar.translatesAutoresizingMaskIntoConstraints = NO;
    topBar.backgroundColor = [UIColor colorWithRed:0.09 green:0.11 blue:0.14 alpha:1.0];
    [self.view addSubview:topBar];

    UILabel *titleLabel = [[UILabel alloc] init];
    titleLabel.translatesAutoresizingMaskIntoConstraints = NO;
    titleLabel.text = self.barTitle ?: @"";
    titleLabel.textColor = [UIColor whiteColor];
    titleLabel.font = [UIFont boldSystemFontOfSize:14.0];
    titleLabel.textAlignment = NSTextAlignmentCenter;
    [topBar addSubview:titleLabel];

    UIButton *closeBtn = [UIButton buttonWithType:UIButtonTypeSystem];
    closeBtn.translatesAutoresizingMaskIntoConstraints = NO;
    [closeBtn setTitle:@"✕" forState:UIControlStateNormal];
    [closeBtn setTitleColor:[UIColor whiteColor] forState:UIControlStateNormal];
    closeBtn.titleLabel.font = [UIFont boldSystemFontOfSize:16.0];
    [closeBtn addTarget:self action:@selector(onTapClose) forControlEvents:UIControlEventTouchUpInside];
    [topBar addSubview:closeBtn];

    self.contentSlot = [[UIView alloc] init];
    self.contentSlot.translatesAutoresizingMaskIntoConstraints = NO;
    [self.view addSubview:self.contentSlot];

    UILayoutGuide *safe = self.view.safeAreaLayoutGuide;
    [NSLayoutConstraint activateConstraints:@[
        [topBar.topAnchor constraintEqualToAnchor:self.view.topAnchor],
        [topBar.leadingAnchor constraintEqualToAnchor:self.view.leadingAnchor],
        [topBar.trailingAnchor constraintEqualToAnchor:self.view.trailingAnchor],
        [topBar.bottomAnchor constraintEqualToAnchor:safe.topAnchor constant:48.0],

        [closeBtn.trailingAnchor constraintEqualToAnchor:topBar.trailingAnchor constant:-12.0],
        [closeBtn.bottomAnchor constraintEqualToAnchor:topBar.bottomAnchor constant:-6.0],
        [closeBtn.widthAnchor constraintEqualToConstant:36.0],
        [closeBtn.heightAnchor constraintEqualToConstant:36.0],

        [titleLabel.leadingAnchor constraintEqualToAnchor:topBar.leadingAnchor constant:48.0],
        [titleLabel.trailingAnchor constraintEqualToAnchor:topBar.trailingAnchor constant:-48.0],
        [titleLabel.centerYAnchor constraintEqualToAnchor:closeBtn.centerYAnchor],

        [self.contentSlot.topAnchor constraintEqualToAnchor:topBar.bottomAnchor],
        [self.contentSlot.leadingAnchor constraintEqualToAnchor:self.view.leadingAnchor],
        [self.contentSlot.trailingAnchor constraintEqualToAnchor:self.view.trailingAnchor],
        [self.contentSlot.bottomAnchor constraintEqualToAnchor:self.view.bottomAnchor],
    ]];

    if (self.hostedWebView != nil) {
        [self.hostedWebView removeFromSuperview];
        self.hostedWebView.translatesAutoresizingMaskIntoConstraints = NO;
        self.hostedWebView.alpha = 1.0;
        self.hostedWebView.userInteractionEnabled = YES;
        [self.contentSlot addSubview:self.hostedWebView];
        [NSLayoutConstraint activateConstraints:@[
            [self.hostedWebView.topAnchor constraintEqualToAnchor:self.contentSlot.topAnchor],
            [self.hostedWebView.leadingAnchor constraintEqualToAnchor:self.contentSlot.leadingAnchor],
            [self.hostedWebView.trailingAnchor constraintEqualToAnchor:self.contentSlot.trailingAnchor],
            [self.hostedWebView.bottomAnchor constraintEqualToAnchor:self.contentSlot.bottomAnchor],
        ]];
    }
}

- (void)onTapClose {
    void (^cb)(void) = self.onUserClose;
    self.onUserClose = nil;
    if (cb) cb();
}

@end

@interface HGBrowserFetchSession : NSObject <WKNavigationDelegate, WKUIDelegate>
@property (nonatomic, copy) NSString *sourceId;
@property (nonatomic, strong) WKWebView *webView;
@property (nonatomic, copy) NSArray<NSString *> *allowedOrigins;
@property (nonatomic, assign) NSInteger lastStatus;
@property (nonatomic, assign) BOOL active;
@property (nonatomic, assign) BOOL modalShown;
@property (nonatomic, assign) BOOL allowInteractive;
@property (nonatomic, assign) BOOL loadFinished;
@property (nonatomic, copy) NSString *barTitle;
@property (nonatomic, copy) NSString *snapshotScript;
@property (nonatomic, strong) NSURL *targetURL;
@property (nonatomic, assign) NSTimeInterval startTime;
@property (nonatomic, assign) NSTimeInterval deadlineTime;
@property (nonatomic, assign) NSTimeInterval autoSettleGraceSecs;
@property (nonatomic, assign) NSTimeInterval interactiveMaxSecs;
@property (nonatomic, assign) NSTimeInterval waitAfterReadySecs;
@property (nonatomic, assign) NSTimeInterval challengeFirstSeen;
@property (nonatomic, strong) NSTimer *pollTimer;
@property (nonatomic, weak) HGBrowserFetchModalController *modalVC;
@property (nonatomic, assign) void *callbackCtx;
@property (nonatomic, assign) hghubx_ios_bf_cb callbackFn;
@end

static NSMutableDictionary<NSString *, HGBrowserFetchSession *> *gSessions = nil;

@implementation HGBrowserFetchSession

- (instancetype)initWithSourceId:(NSString *)sourceId {
    self = [super init];
    if (self) {
        _sourceId = [sourceId copy];
        WKWebViewConfiguration *cfg = [[WKWebViewConfiguration alloc] init];
        cfg.websiteDataStore = [WKWebsiteDataStore nonPersistentDataStore];
        cfg.allowsInlineMediaPlayback = YES;
        _webView = [[WKWebView alloc] initWithFrame:CGRectMake(0, 0, 390, 720) configuration:cfg];
        _webView.navigationDelegate = self;
        _webView.UIDelegate = self;
        _webView.opaque = YES;
        _webView.backgroundColor = [UIColor colorWithRed:0.07 green:0.08 blue:0.11 alpha:1.0];
        [self attachHidden];
    }
    return self;
}

- (void)attachHidden {
    UIWindow *win = hg_bf_key_window();
    if (win == nil || self.webView == nil) return;
    [self.webView removeFromSuperview];
    self.webView.translatesAutoresizingMaskIntoConstraints = YES;
    self.webView.frame = CGRectMake(0, 0, 390, 720);
    self.webView.alpha = 0.01;
    self.webView.userInteractionEnabled = NO;
    [win insertSubview:self.webView atIndex:0];
}

- (void)dismissModalIfShown {
    self.modalShown = NO;
    HGBrowserFetchModalController *modal = self.modalVC;
    self.modalVC = nil;
    if (modal != nil) {
        modal.onUserClose = nil;
        [self attachHidden];
        if (modal.presentingViewController != nil) {
            [modal dismissViewControllerAnimated:YES completion:nil];
        }
    } else {
        [self attachHidden];
    }
}

- (void)finishWithDict:(NSDictionary *)dict {
    if (!self.active) return;
    self.active = NO;
    [self.pollTimer invalidate];
    self.pollTimer = nil;
    [self dismissModalIfShown];

    void *ctx = self.callbackCtx;
    hghubx_ios_bf_cb cb = self.callbackFn;
    self.callbackCtx = NULL;
    self.callbackFn = NULL;
    if (cb == NULL) return;

    NSError *err = nil;
    NSData *data = [NSJSONSerialization dataWithJSONObject:dict options:0 error:&err];
    if (err != nil || data == nil) {
        cb(ctx, NULL);
        return;
    }
    NSString *json = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
    cb(ctx, [json UTF8String]);
}

- (void)finishWithErrorKey:(NSString *)key {
    [self finishWithDict:@{
        @"ok": @NO,
        @"status": @0,
        @"url": self.targetURL.absoluteString ?: @"",
        @"html": @"",
        @"cookies": @{},
        @"oversized": @NO,
        @"error": key ?: @"error.sourceBrowserFetchFailed",
    }];
}

- (void)collectCookiesAndFinish:(NSString *)finalUrl html:(NSString *)html status:(NSInteger)status oversized:(BOOL)oversized {
    NSURL *parsedFinal = [NSURL URLWithString:finalUrl ?: @""] ?: self.targetURL;
    NSString *finalHost = [[parsedFinal.host ?: @"" lowercaseString] stringByTrimmingCharactersInSet:[NSCharacterSet characterSetWithCharactersInString:@"."]];
    WKHTTPCookieStore *cookieStore = self.webView.configuration.websiteDataStore.httpCookieStore;
    __weak typeof(self) weakSelf = self;
    [cookieStore getAllCookies:^(NSArray<NSHTTPCookie *> *cookies) {
        __strong typeof(weakSelf) strongSelf = weakSelf;
        if (!strongSelf || !strongSelf.active) return;
        NSMutableDictionary<NSString *, NSString *> *outCookies = [NSMutableDictionary dictionary];
        for (NSHTTPCookie *c in cookies) {
            NSString *domain = [[c.domain ?: @"" lowercaseString] stringByTrimmingCharactersInSet:[NSCharacterSet characterSetWithCharactersInString:@"."]];
            if (finalHost.length > 0 && domain.length > 0 &&
                ([finalHost isEqualToString:domain] || [finalHost hasSuffix:[@"." stringByAppendingString:domain]])) {
                if (c.name.length > 0 && c.value.length > 0) {
                    outCookies[c.name] = c.value;
                }
            }
        }
        [strongSelf finishWithDict:@{
            @"ok": @YES,
            @"status": @(status > 0 ? status : 200),
            @"url": finalUrl ?: @"",
            @"html": html ?: @"",
            @"cookies": outCookies,
            @"oversized": @(oversized),
        }];
    }];
}

- (void)presentInteractiveModal {
    if (self.modalShown) return;
    UIViewController *presenter = hg_bf_top_presenter();
    if (presenter == nil) {
        [self finishWithErrorKey:@"error.sourceBrowserFetchUnavailable"];
        return;
    }
    self.modalShown = YES;
    self.deadlineTime = CACurrentMediaTime() + self.interactiveMaxSecs;
    HGBrowserFetchModalController *modal = [[HGBrowserFetchModalController alloc] init];
    modal.barTitle = self.barTitle;
    modal.hostedWebView = self.webView;
    modal.modalPresentationStyle = UIModalPresentationFullScreen;
    __weak typeof(self) weakSelf = self;
    modal.onUserClose = ^{
        [weakSelf finishWithErrorKey:@"error.sourceBrowserFetchCancelled"];
    };
    self.modalVC = modal;
    [presenter presentViewController:modal animated:YES completion:nil];
}

- (void)pollTick {
    if (!self.active) return;
    NSTimeInterval now = CACurrentMediaTime();
    if (now >= self.deadlineTime) {
        [self finishWithErrorKey:@"error.sourceBrowserFetchTimeout"];
        return;
    }
    if (!self.loadFinished && (now - self.startTime) < 1.5) {
        return;
    }
    __weak typeof(self) weakSelf = self;
    [self.webView evaluateJavaScript:self.snapshotScript completionHandler:^(id result, NSError *error) {
        __strong typeof(weakSelf) strongSelf = weakSelf;
        if (!strongSelf || !strongSelf.active) return;
        if (error != nil || ![result isKindOfClass:[NSString class]]) return;
        NSData *raw = [(NSString *)result dataUsingEncoding:NSUTF8StringEncoding];
        NSDictionary *snap = [NSJSONSerialization JSONObjectWithData:raw options:0 error:nil];
        if (![snap isKindOfClass:[NSDictionary class]]) return;

        BOOL oversized = [snap[@"oversized"] boolValue];
        NSString *urlStr = [snap[@"url"] isKindOfClass:[NSString class]] ? snap[@"url"] : @"";
        NSString *title = [snap[@"title"] isKindOfClass:[NSString class]] ? snap[@"title"] : @"";
        NSString *ready = [snap[@"readyState"] isKindOfClass:[NSString class]] ? snap[@"readyState"] : @"";
        NSString *html = [snap[@"html"] isKindOfClass:[NSString class]] ? snap[@"html"] : @"";
        BOOL selectorFound = [snap[@"selectorFound"] boolValue];

        if (oversized) {
            [strongSelf finishWithDict:@{
                @"ok": @NO,
                @"status": @(strongSelf.lastStatus > 0 ? strongSelf.lastStatus : 200),
                @"url": urlStr,
                @"html": @"",
                @"cookies": @{},
                @"oversized": @YES,
            }];
            return;
        }
        if (urlStr.length == 0 || [urlStr isEqualToString:@"about:blank"]) return;
        if (![ready isEqualToString:@"complete"] && ![ready isEqualToString:@"interactive"]) return;

        if (hg_bf_looks_like_challenge(strongSelf.lastStatus, title, html)) {
            NSTimeInterval tNow = CACurrentMediaTime();
            if (strongSelf.challengeFirstSeen == 0) {
                strongSelf.challengeFirstSeen = tNow;
            } else if (!strongSelf.modalShown && (tNow - strongSelf.challengeFirstSeen) >= strongSelf.autoSettleGraceSecs) {
                if (!strongSelf.allowInteractive) {
                    [strongSelf finishWithErrorKey:@"error.sourceBrowserFetchTimeout"];
                    return;
                }
                [strongSelf presentInteractiveModal];
            }
            return;
        }

        if (!selectorFound) return;

        if (strongSelf.waitAfterReadySecs > 0) {
            NSTimeInterval extra = strongSelf.waitAfterReadySecs;
            strongSelf.waitAfterReadySecs = 0;
            [strongSelf.pollTimer invalidate];
            strongSelf.pollTimer = nil;
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(extra * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
                if (!strongSelf.active) return;
                [strongSelf.webView evaluateJavaScript:strongSelf.snapshotScript completionHandler:^(id r2, NSError *e2) {
                    if (!strongSelf.active) return;
                    NSString *fUrl = urlStr;
                    NSString *fHtml = html;
                    BOOL fOver = NO;
                    if (e2 == nil && [r2 isKindOfClass:[NSString class]]) {
                        NSDictionary *s2 = [NSJSONSerialization JSONObjectWithData:[(NSString *)r2 dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil];
                        if ([s2 isKindOfClass:[NSDictionary class]]) {
                            if ([s2[@"url"] isKindOfClass:[NSString class]]) fUrl = s2[@"url"];
                            if ([s2[@"html"] isKindOfClass:[NSString class]]) fHtml = s2[@"html"];
                            fOver = [s2[@"oversized"] boolValue];
                        }
                    }
                    [strongSelf collectCookiesAndFinish:fUrl html:fHtml status:strongSelf.lastStatus oversized:fOver];
                }];
            });
            return;
        }

        [strongSelf collectCookiesAndFinish:urlStr html:html status:strongSelf.lastStatus oversized:NO];
    }];
}

- (void)startWithConfig:(NSDictionary *)cfg ctx:(void *)ctx cb:(hghubx_ios_bf_cb)cb {
    if (self.active) {
        [self finishWithErrorKey:@"error.sourceBrowserFetchCancelled"];
    }
    NSURL *url = [NSURL URLWithString:cfg[@"url"] ?: @""];
    NSArray<NSString *> *origins = [cfg[@"allowedOrigins"] isKindOfClass:[NSArray class]] ? cfg[@"allowedOrigins"] : @[];
    if (url == nil || !hg_bf_url_allowed(url, origins, YES)) {
        self.active = YES;
        self.callbackCtx = ctx;
        self.callbackFn = cb;
        [self finishWithErrorKey:@"error.sourceBrowserFetchFailed"];
        return;
    }

    self.allowedOrigins = origins;
    self.targetURL = url;
    self.barTitle = [cfg[@"title"] isKindOfClass:[NSString class]] ? cfg[@"title"] : @"";
    self.snapshotScript = [cfg[@"snapshotScript"] isKindOfClass:[NSString class]] ? cfg[@"snapshotScript"] : @"";
    self.allowInteractive = [cfg[@"interactive"] boolValue];
    self.lastStatus = 0;
    self.loadFinished = NO;
    self.challengeFirstSeen = 0;
    self.startTime = CACurrentMediaTime();
    self.autoSettleGraceSecs = ([cfg[@"autoSettleGraceMs"] doubleValue] ?: 2500.0) / 1000.0;
    self.interactiveMaxSecs = ([cfg[@"interactiveMaxWaitMs"] doubleValue] ?: 90000.0) / 1000.0;
    self.waitAfterReadySecs = ([cfg[@"waitMs"] doubleValue] ?: 0.0) / 1000.0;
    double timeoutSecs = ([cfg[@"timeoutMs"] doubleValue] ?: 15000.0) / 1000.0;
    self.deadlineTime = self.startTime + timeoutSecs;
    self.callbackCtx = ctx;
    self.callbackFn = cb;
    self.active = YES;

    [self attachHidden];

    NSDictionary *reqCookies = [cfg[@"cookies"] isKindOfClass:[NSDictionary class]] ? cfg[@"cookies"] : @{};
    void (^beginLoad)(void) = ^{
        if (!self.active) return;
        [self.webView loadRequest:[NSURLRequest requestWithURL:url]];
        __weak typeof(self) weakSelf = self;
        self.pollTimer = [NSTimer scheduledTimerWithTimeInterval:0.45 repeats:YES block:^(NSTimer * _Nonnull timer) {
            (void)timer;
            [weakSelf pollTick];
        }];
    };

    if (reqCookies.count > 0 && url.host.length > 0) {
        WKHTTPCookieStore *store = self.webView.configuration.websiteDataStore.httpCookieStore;
        dispatch_group_t grp = dispatch_group_create();
        for (NSString *k in reqCookies) {
            id v = reqCookies[k];
            if (![k isKindOfClass:[NSString class]] || ![v isKindOfClass:[NSString class]]) continue;
            NSHTTPCookie *cookie = [NSHTTPCookie cookieWithProperties:@{
                NSHTTPCookieDomain: url.host,
                NSHTTPCookiePath: @"/",
                NSHTTPCookieName: k,
                NSHTTPCookieValue: v,
                NSHTTPCookieSecure: @"TRUE",
            }];
            if (cookie != nil) {
                dispatch_group_enter(grp);
                [store setCookie:cookie completionHandler:^{ dispatch_group_leave(grp); }];
            }
        }
        dispatch_group_notify(grp, dispatch_get_main_queue(), beginLoad);
    } else {
        beginLoad();
    }
}

- (void)wipeAndDestroy {
    if (self.active) {
        [self finishWithErrorKey:@"error.sourceBrowserFetchCancelled"];
    }
    [self dismissModalIfShown];
    [self.webView stopLoading];
    self.webView.navigationDelegate = nil;
    self.webView.UIDelegate = nil;
    [self.webView removeFromSuperview];
    NSSet<NSString *> *types = [WKWebsiteDataStore allWebsiteDataTypes];
    [self.webView.configuration.websiteDataStore removeDataOfTypes:types
                                                     modifiedSince:[NSDate distantPast]
                                                 completionHandler:^{}];
    self.webView = nil;
}

- (void)webView:(WKWebView *)webView
decidePolicyForNavigationAction:(WKNavigationAction *)navigationAction
decisionHandler:(void (^)(WKNavigationActionPolicy))decisionHandler {
    (void)webView;
    BOOL isMain = (navigationAction.targetFrame == nil) || navigationAction.targetFrame.isMainFrame;
    if (hg_bf_url_allowed(navigationAction.request.URL, self.allowedOrigins, isMain)) {
        decisionHandler(WKNavigationActionPolicyAllow);
    } else {
        decisionHandler(WKNavigationActionPolicyCancel);
    }
}

- (void)webView:(WKWebView *)webView
decidePolicyForNavigationResponse:(WKNavigationResponse *)navigationResponse
decisionHandler:(void (^)(WKNavigationResponsePolicy))decisionHandler {
    (void)webView;
    if (navigationResponse.isForMainFrame && [navigationResponse.response isKindOfClass:[NSHTTPURLResponse class]]) {
        self.lastStatus = ((NSHTTPURLResponse *)navigationResponse.response).statusCode;
    }
    decisionHandler(WKNavigationResponsePolicyAllow);
}

- (void)webView:(WKWebView *)webView didFinishNavigation:(WKNavigation *)navigation {
    (void)webView;
    (void)navigation;
    self.loadFinished = YES;
    [self pollTick];
}

- (WKWebView *)webView:(WKWebView *)webView
createWebViewWithConfiguration:(WKWebViewConfiguration *)configuration
   forNavigationAction:(WKNavigationAction *)navigationAction
        windowFeatures:(WKWindowFeatures *)windowFeatures {
    (void)configuration;
    (void)windowFeatures;
    if (navigationAction.targetFrame == nil &&
        hg_bf_url_allowed(navigationAction.request.URL, self.allowedOrigins, YES)) {
        [webView loadRequest:navigationAction.request];
    }
    return nil;
}

@end

int hghubx_ios_browser_fetch_start(const char *request_json, void *ctx, hghubx_ios_bf_cb cb) {
    if (request_json == NULL || cb == NULL) return 0;
    NSString *str = [NSString stringWithUTF8String:request_json];
    if (str == nil) return 0;
    NSData *data = [str dataUsingEncoding:NSUTF8StringEncoding];
    NSDictionary *cfg = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
    if (![cfg isKindOfClass:[NSDictionary class]]) return 0;
    NSString *sourceId = [cfg[@"sourceId"] isKindOfClass:[NSString class]] ? cfg[@"sourceId"] : @"";
    if (sourceId.length == 0) return 0;

    dispatch_async(dispatch_get_main_queue(), ^{
        if (gSessions == nil) gSessions = [NSMutableDictionary dictionary];
        HGBrowserFetchSession *session = gSessions[sourceId];
        if (session == nil) {
            session = [[HGBrowserFetchSession alloc] initWithSourceId:sourceId];
            gSessions[sourceId] = session;
        }
        [session startWithConfig:cfg ctx:ctx cb:cb];
    });
    return 1;
}

void hghubx_ios_browser_fetch_cancel(const char *source_id) {
    NSString *sid = source_id ? [NSString stringWithUTF8String:source_id] : nil;
    dispatch_async(dispatch_get_main_queue(), ^{
        if (sid.length > 0) {
            HGBrowserFetchSession *s = gSessions[sid];
            [s finishWithErrorKey:@"error.sourceBrowserFetchCancelled"];
        }
    });
}

void hghubx_ios_browser_fetch_clear(const char *source_id) {
    NSString *sid = source_id ? [NSString stringWithUTF8String:source_id] : nil;
    dispatch_async(dispatch_get_main_queue(), ^{
        if (gSessions == nil) return;
        if (sid.length > 0) {
            HGBrowserFetchSession *s = gSessions[sid];
            [s wipeAndDestroy];
            [gSessions removeObjectForKey:sid];
        } else {
            for (HGBrowserFetchSession *s in [gSessions allValues]) {
                [s wipeAndDestroy];
            }
            [gSessions removeAllObjects];
        }
    });
}
