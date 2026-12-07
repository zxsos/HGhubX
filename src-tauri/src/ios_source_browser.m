#import <Foundation/Foundation.h>
#import <UIKit/UIKit.h>
#import <WebKit/WebKit.h>

static BOOL hg_sb_is_blocked_host(NSString *rawHost) {
    if (rawHost.length == 0) {
        return YES;
    }
    NSString *host = [[rawHost lowercaseString] stringByTrimmingCharactersInSet:[NSCharacterSet characterSetWithCharactersInString:@"."]];
    if (host.length == 0) {
        return YES;
    }
    if ([host isEqualToString:@"localhost"] ||
        [host hasSuffix:@".localhost"] ||
        [host isEqualToString:@"local"] ||
        [host hasSuffix:@".local"] ||
        [host isEqualToString:@"internal"] ||
        [host hasSuffix:@".internal"] ||
        [host isEqualToString:@"home.arpa"] ||
        [host hasSuffix:@".home.arpa"]) {
        return YES;
    }
    if ([host containsString:@":"]) {
        return YES;
    }
    NSArray<NSString *> *parts = [host componentsSeparatedByString:@"."];
    if (parts.count == 4) {
        BOOL allDigits = YES;
        int octets[4] = {0, 0, 0, 0};
        for (NSUInteger i = 0; i < 4; i++) {
            NSString *p = parts[i];
            if (p.length == 0 || p.length > 3) {
                allDigits = NO;
                break;
            }
            for (NSUInteger j = 0; j < p.length; j++) {
                unichar ch = [p characterAtIndex:j];
                if (ch < '0' || ch > '9') {
                    allDigits = NO;
                    break;
                }
            }
            if (!allDigits) {
                break;
            }
            octets[i] = [p intValue];
            if (octets[i] < 0 || octets[i] > 255) {
                return YES;
            }
        }
        if (allDigits) {
            if (octets[0] == 198 && (octets[1] == 18 || octets[1] == 19)) {
                return NO;
            }
            if (octets[0] == 0 || octets[0] == 10 || octets[0] == 127) {
                return YES;
            }
            if (octets[0] == 169 && octets[1] == 254) {
                return YES;
            }
            if (octets[0] == 172 && octets[1] >= 16 && octets[1] <= 31) {
                return YES;
            }
            if (octets[0] == 192 && octets[1] == 168) {
                return YES;
            }
            if (octets[0] == 100 && octets[1] >= 64 && octets[1] <= 127) {
                return YES;
            }
            if (octets[0] >= 224) {
                return YES;
            }
        }
    }
    return NO;
}

static BOOL hg_sb_origin_matches(NSURL *target, NSString *entry) {
    NSString *trimmed = [entry stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
    while ([trimmed hasSuffix:@"/"]) {
        trimmed = [trimmed substringToIndex:trimmed.length - 1];
    }
    if (trimmed.length == 0) {
        return NO;
    }
    NSString *lowerEntry = [trimmed lowercaseString];
    NSString *host = [[target.host ?: @"" lowercaseString] stringByTrimmingCharactersInSet:[NSCharacterSet characterSetWithCharactersInString:@"."]];
    if (host.length == 0) {
        return NO;
    }
    if ([lowerEntry hasPrefix:@"https://*."]) {
        if (target.port != nil && [target.port intValue] != 443) {
            return NO;
        }
        NSString *baseDomain = [[lowerEntry substringFromIndex:10] stringByTrimmingCharactersInSet:[NSCharacterSet characterSetWithCharactersInString:@"."]];
        if (baseDomain.length == 0) {
            return NO;
        }
        NSString *suffix = [@"." stringByAppendingString:baseDomain];
        if (host.length <= suffix.length || ![host hasSuffix:suffix]) {
            return NO;
        }
        NSString *sub = [host substringToIndex:host.length - suffix.length];
        return sub.length > 0 && ![sub hasPrefix:@"."] && ![sub hasSuffix:@"."];
    }
    NSURL *allowed = [NSURL URLWithString:trimmed];
    if (allowed == nil || allowed.host == nil) {
        return NO;
    }
    if ([[allowed.scheme ?: @"" lowercaseString] isEqualToString:@"https"] == NO) {
        return NO;
    }
    NSString *allowedHost = [[allowed.host lowercaseString] stringByTrimmingCharactersInSet:[NSCharacterSet characterSetWithCharactersInString:@"."]];
    if (![host isEqualToString:allowedHost]) {
        return NO;
    }
    int targetPort = target.port ? [target.port intValue] : 443;
    int allowedPort = allowed.port ? [allowed.port intValue] : 443;
    return targetPort == allowedPort;
}

static BOOL hg_sb_is_allowed_about(NSString *abs) {
    NSString *lower = [abs lowercaseString];
    if ([lower isEqualToString:@"about:blank"] ||
        [lower hasPrefix:@"about:blank#"] ||
        [lower hasPrefix:@"about:blank?"]) {
        return YES;
    }
    return [lower isEqualToString:@"about:srcdoc"] ||
        [lower hasPrefix:@"about:srcdoc#"] ||
        [lower hasPrefix:@"about:srcdoc?"];
}

static BOOL hg_sb_is_challenge_subframe_url(NSURL *url) {
    if (url.port != nil && [url.port intValue] != 443) return NO;
    NSString *lowerHost = [[url.host ?: @"" lowercaseString]
        stringByTrimmingCharactersInSet:[NSCharacterSet characterSetWithCharactersInString:@"."]];
    if ([lowerHost isEqualToString:@"challenges.cloudflare.com"] ||
        [lowerHost hasSuffix:@".challenges.cloudflare.com"]) {
        return YES;
    }
    if ([lowerHost isEqualToString:@"newassets.hcaptcha.com"] ||
        [lowerHost isEqualToString:@"assets.hcaptcha.com"] ||
        [lowerHost isEqualToString:@"js.hcaptcha.com"] ||
        [lowerHost isEqualToString:@"hcaptcha.com"]) {
        return YES;
    }
    NSString *path = url.path ?: @"";
    return ([lowerHost isEqualToString:@"www.google.com"] ||
            [lowerHost isEqualToString:@"www.recaptcha.net"] ||
            [lowerHost isEqualToString:@"www.gstatic.com"]) &&
           ([path isEqualToString:@"/recaptcha"] || [path hasPrefix:@"/recaptcha/"]);
}

static BOOL hg_sb_url_allowed(NSURL *url, NSArray<NSString *> *allowedOrigins, BOOL isMainFrame) {
    if (url == nil) {
        return NO;
    }
    NSString *abs = url.absoluteString ?: @"";
    if (hg_sb_is_allowed_about(abs)) {
        return YES;
    }
    NSString *scheme = [url.scheme ?: @"" lowercaseString];
    if (!isMainFrame && [scheme isEqualToString:@"blob"]) {
        NSString *innerStr = abs.length > 5 ? [abs substringFromIndex:5] : @"";
        if ([innerStr hasPrefix:@"null/"]) return YES;
        NSURL *innerUrl = [NSURL URLWithString:innerStr];
        if (innerUrl == nil || ![[innerUrl.scheme ?: @"" lowercaseString] isEqualToString:@"https"]) {
            return NO;
        }
        return hg_sb_url_allowed(innerUrl, allowedOrigins, NO);
    }
    if ([scheme isEqualToString:@"https"] == NO) {
        return NO;
    }
    if (url.user != nil || url.password != nil) {
        return NO;
    }
    if (hg_sb_is_blocked_host(url.host)) {
        return NO;
    }
    if (!isMainFrame && hg_sb_is_challenge_subframe_url(url)) {
        return YES;
    }
    for (NSString *entry in allowedOrigins) {
        if (hg_sb_origin_matches(url, entry)) {
            return YES;
        }
    }
    return NO;
}

@interface HGSourceBrowserController : UIViewController <WKNavigationDelegate, WKUIDelegate>
@property (nonatomic, copy) NSString *sourceTitle;
@property (nonatomic, strong) NSURL *initialURL;
@property (nonatomic, copy) NSArray<NSString *> *allowedOrigins;
@property (nonatomic, copy) NSString *backLabel;
@property (nonatomic, copy) NSString *reloadLabel;
@property (nonatomic, copy) NSString *closeLabel;
@property (nonatomic, strong) WKWebView *webView;
@property (nonatomic, strong) UIButton *backButton;
@property (nonatomic, strong) UILabel *hostLabel;
@property (nonatomic, strong) UIProgressView *progressView;
@property (nonatomic, assign) BOOL observersAttached;
@end

static __weak HGSourceBrowserController *gCurrentBrowser = nil;

@implementation HGSourceBrowserController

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

    UIButton *backBtn = [UIButton buttonWithType:UIButtonTypeSystem];
    backBtn.translatesAutoresizingMaskIntoConstraints = NO;
    [backBtn setTitle:[NSString stringWithFormat:@"‹ %@", self.backLabel ?: @"Back"] forState:UIControlStateNormal];
    [backBtn setTitleColor:[UIColor whiteColor] forState:UIControlStateNormal];
    [backBtn setTitleColor:[UIColor colorWithWhite:1.0 alpha:0.35] forState:UIControlStateDisabled];
    backBtn.titleLabel.font = [UIFont systemFontOfSize:15.0 weight:UIFontWeightMedium];
    backBtn.enabled = NO;
    [backBtn addTarget:self action:@selector(onTapBack) forControlEvents:UIControlEventTouchUpInside];
    [topBar addSubview:backBtn];
    self.backButton = backBtn;

    UIButton *reloadBtn = [UIButton buttonWithType:UIButtonTypeSystem];
    reloadBtn.translatesAutoresizingMaskIntoConstraints = NO;
    [reloadBtn setTitle:(self.reloadLabel ?: @"Reload") forState:UIControlStateNormal];
    [reloadBtn setTitleColor:[UIColor colorWithWhite:0.92 alpha:1.0] forState:UIControlStateNormal];
    reloadBtn.titleLabel.font = [UIFont systemFontOfSize:14.0 weight:UIFontWeightRegular];
    [reloadBtn addTarget:self action:@selector(onTapReload) forControlEvents:UIControlEventTouchUpInside];
    [topBar addSubview:reloadBtn];

    UIStackView *titleStack = [[UIStackView alloc] init];
    titleStack.translatesAutoresizingMaskIntoConstraints = NO;
    titleStack.axis = UILayoutConstraintAxisVertical;
    titleStack.alignment = UIStackViewAlignmentCenter;
    titleStack.spacing = 1.0;

    UILabel *titleLabel = [[UILabel alloc] init];
    titleLabel.text = self.sourceTitle ?: @"";
    titleLabel.textColor = [UIColor whiteColor];
    titleLabel.font = [UIFont systemFontOfSize:14.0 weight:UIFontWeightSemibold];
    titleLabel.lineBreakMode = NSLineBreakByTruncatingTail;
    [titleStack addArrangedSubview:titleLabel];

    UILabel *hostLabel = [[UILabel alloc] init];
    hostLabel.text = self.initialURL.host ?: @"";
    hostLabel.textColor = [UIColor colorWithWhite:0.68 alpha:1.0];
    hostLabel.font = [UIFont systemFontOfSize:11.0 weight:UIFontWeightRegular];
    hostLabel.lineBreakMode = NSLineBreakByTruncatingMiddle;
    [titleStack addArrangedSubview:hostLabel];
    self.hostLabel = hostLabel;
    [topBar addSubview:titleStack];

    UIButton *closeBtn = [UIButton buttonWithType:UIButtonTypeSystem];
    closeBtn.translatesAutoresizingMaskIntoConstraints = NO;
    [closeBtn setTitle:(self.closeLabel ?: @"Close") forState:UIControlStateNormal];
    [closeBtn setTitleColor:[UIColor whiteColor] forState:UIControlStateNormal];
    closeBtn.titleLabel.font = [UIFont systemFontOfSize:15.0 weight:UIFontWeightSemibold];
    [closeBtn addTarget:self action:@selector(onTapClose) forControlEvents:UIControlEventTouchUpInside];
    [topBar addSubview:closeBtn];

    UIProgressView *progress = [[UIProgressView alloc] initWithProgressViewStyle:UIProgressViewStyleBar];
    progress.translatesAutoresizingMaskIntoConstraints = NO;
    progress.progressTintColor = [UIColor colorWithRed:0.24 green:0.56 blue:0.98 alpha:1.0];
    progress.trackTintColor = [UIColor clearColor];
    progress.hidden = YES;
    [topBar addSubview:progress];
    self.progressView = progress;

    WKWebViewConfiguration *cfg = [[WKWebViewConfiguration alloc] init];
    cfg.websiteDataStore = [WKWebsiteDataStore nonPersistentDataStore];
    cfg.allowsInlineMediaPlayback = YES;
    cfg.mediaTypesRequiringUserActionForPlayback = WKAudiovisualMediaTypeNone;

    WKWebView *wv = [[WKWebView alloc] initWithFrame:CGRectZero configuration:cfg];
    wv.translatesAutoresizingMaskIntoConstraints = NO;
    wv.navigationDelegate = self;
    wv.UIDelegate = self;
    wv.allowsBackForwardNavigationGestures = YES;
    wv.opaque = YES;
    wv.backgroundColor = [UIColor colorWithRed:0.07 green:0.08 blue:0.11 alpha:1.0];
    [self.view addSubview:wv];
    self.webView = wv;

    [wv addObserver:self forKeyPath:@"canGoBack" options:NSKeyValueObservingOptionNew context:NULL];
    [wv addObserver:self forKeyPath:@"URL" options:NSKeyValueObservingOptionNew context:NULL];
    [wv addObserver:self forKeyPath:@"estimatedProgress" options:NSKeyValueObservingOptionNew context:NULL];
    self.observersAttached = YES;

    UILayoutGuide *safe = self.view.safeAreaLayoutGuide;
    [NSLayoutConstraint activateConstraints:@[
        [topBar.topAnchor constraintEqualToAnchor:self.view.topAnchor],
        [topBar.leadingAnchor constraintEqualToAnchor:self.view.leadingAnchor],
        [topBar.trailingAnchor constraintEqualToAnchor:self.view.trailingAnchor],
        [topBar.bottomAnchor constraintEqualToAnchor:safe.topAnchor constant:48.0],

        [backBtn.leadingAnchor constraintEqualToAnchor:safe.leadingAnchor constant:12.0],
        [backBtn.bottomAnchor constraintEqualToAnchor:topBar.bottomAnchor],
        [backBtn.heightAnchor constraintEqualToConstant:48.0],

        [reloadBtn.leadingAnchor constraintEqualToAnchor:backBtn.trailingAnchor constant:12.0],
        [reloadBtn.bottomAnchor constraintEqualToAnchor:topBar.bottomAnchor],
        [reloadBtn.heightAnchor constraintEqualToConstant:48.0],

        [closeBtn.trailingAnchor constraintEqualToAnchor:safe.trailingAnchor constant:-14.0],
        [closeBtn.bottomAnchor constraintEqualToAnchor:topBar.bottomAnchor],
        [closeBtn.heightAnchor constraintEqualToConstant:48.0],

        [titleStack.centerXAnchor constraintEqualToAnchor:topBar.centerXAnchor],
        [titleStack.centerYAnchor constraintEqualToAnchor:backBtn.centerYAnchor],
        [titleStack.leadingAnchor constraintGreaterThanOrEqualToAnchor:reloadBtn.trailingAnchor constant:8.0],
        [titleStack.trailingAnchor constraintLessThanOrEqualToAnchor:closeBtn.leadingAnchor constant:-8.0],

        [progress.leadingAnchor constraintEqualToAnchor:topBar.leadingAnchor],
        [progress.trailingAnchor constraintEqualToAnchor:topBar.trailingAnchor],
        [progress.bottomAnchor constraintEqualToAnchor:topBar.bottomAnchor],
        [progress.heightAnchor constraintEqualToConstant:2.0],

        [wv.topAnchor constraintEqualToAnchor:topBar.bottomAnchor],
        [wv.leadingAnchor constraintEqualToAnchor:self.view.leadingAnchor],
        [wv.trailingAnchor constraintEqualToAnchor:self.view.trailingAnchor],
        [wv.bottomAnchor constraintEqualToAnchor:self.view.bottomAnchor],
    ]];

    [backBtn setContentCompressionResistancePriority:UILayoutPriorityRequired forAxis:UILayoutConstraintAxisHorizontal];
    [reloadBtn setContentCompressionResistancePriority:UILayoutPriorityRequired forAxis:UILayoutConstraintAxisHorizontal];
    [closeBtn setContentCompressionResistancePriority:UILayoutPriorityRequired forAxis:UILayoutConstraintAxisHorizontal];

    if (self.initialURL != nil) {
        [wv loadRequest:[NSURLRequest requestWithURL:self.initialURL]];
    }
}

- (void)detachObserversAndCleanup {
    if (self.observersAttached && self.webView != nil) {
        @try {
            [self.webView removeObserver:self forKeyPath:@"canGoBack"];
            [self.webView removeObserver:self forKeyPath:@"URL"];
            [self.webView removeObserver:self forKeyPath:@"estimatedProgress"];
        } @catch (NSException *exception) {
            (void)exception;
        }
        self.observersAttached = NO;
    }
    if (self.webView != nil) {
        [self.webView stopLoading];
        self.webView.navigationDelegate = nil;
        self.webView.UIDelegate = nil;
        NSSet<NSString *> *types = [WKWebsiteDataStore allWebsiteDataTypes];
        [self.webView.configuration.websiteDataStore removeDataOfTypes:types
                                                         modifiedSince:[NSDate distantPast]
                                                     completionHandler:^{}];
    }
}

- (void)dealloc {
    [self detachObserversAndCleanup];
}

- (void)observeValueForKeyPath:(NSString *)keyPath
                      ofObject:(id)object
                        change:(NSDictionary<NSKeyValueChangeKey,id> *)change
                       context:(void *)context {
    if (object != self.webView) {
        [super observeValueForKeyPath:keyPath ofObject:object change:change context:context];
        return;
    }
    if ([keyPath isEqualToString:@"canGoBack"]) {
        self.backButton.enabled = self.webView.canGoBack;
    } else if ([keyPath isEqualToString:@"URL"]) {
        NSString *host = self.webView.URL.host;
        if (host.length > 0) {
            self.hostLabel.text = host;
        }
    } else if ([keyPath isEqualToString:@"estimatedProgress"]) {
        double p = self.webView.estimatedProgress;
        self.progressView.hidden = (p >= 0.99);
        [self.progressView setProgress:(float)p animated:YES];
    }
}

- (void)onTapBack {
    if (self.webView.canGoBack) {
        [self.webView goBack];
    }
}

- (void)onTapReload {
    if (self.webView.URL != nil) {
        [self.webView reload];
    } else if (self.initialURL != nil) {
        [self.webView loadRequest:[NSURLRequest requestWithURL:self.initialURL]];
    }
}

- (void)onTapClose {
    [self detachObserversAndCleanup];
    [self dismissViewControllerAnimated:YES completion:nil];
}

- (void)webView:(WKWebView *)webView
decidePolicyForNavigationAction:(WKNavigationAction *)navigationAction
decisionHandler:(void (^)(WKNavigationActionPolicy))decisionHandler {
    BOOL isMainFrame = (navigationAction.targetFrame == nil) || navigationAction.targetFrame.isMainFrame;
    if (hg_sb_url_allowed(navigationAction.request.URL, self.allowedOrigins, isMainFrame)) {
        decisionHandler(WKNavigationActionPolicyAllow);
    } else {
        decisionHandler(WKNavigationActionPolicyCancel);
    }
}

- (WKWebView *)webView:(WKWebView *)webView
createWebViewWithConfiguration:(WKWebViewConfiguration *)configuration
   forNavigationAction:(WKNavigationAction *)navigationAction
        windowFeatures:(WKWindowFeatures *)windowFeatures {
    (void)configuration;
    (void)windowFeatures;
    if (navigationAction.targetFrame == nil &&
        hg_sb_url_allowed(navigationAction.request.URL, self.allowedOrigins, YES)) {
        [webView loadRequest:navigationAction.request];
    }
    return nil;
}

@end

static UIViewController *hg_sb_top_presenter(void) {
    UIWindow *targetWindow = nil;
    for (UIScene *scene in [UIApplication sharedApplication].connectedScenes) {
        if (![scene isKindOfClass:[UIWindowScene class]]) {
            continue;
        }
        UIWindowScene *ws = (UIWindowScene *)scene;
        if (ws.activationState != UISceneActivationStateForegroundActive &&
            ws.activationState != UISceneActivationStateForegroundInactive) {
            continue;
        }
        for (UIWindow *win in ws.windows) {
            if (win.isKeyWindow) {
                targetWindow = win;
                break;
            }
            if (targetWindow == nil && !win.isHidden) {
                targetWindow = win;
            }
        }
        if (targetWindow != nil) {
            break;
        }
    }
    UIViewController *top = targetWindow.rootViewController;
    while (top.presentedViewController != nil && !top.presentedViewController.isBeingDismissed) {
        top = top.presentedViewController;
    }
    return top;
}

int hghubx_ios_open_source_browser(
    const char *title,
    const char *url,
    const char *origins_joined,
    const char *back_label,
    const char *reload_label,
    const char *close_label
) {
    if (url == NULL) {
        return 0;
    }
    NSString *nsTitle = title ? [NSString stringWithUTF8String:title] : @"";
    NSString *nsUrl = [NSString stringWithUTF8String:url];
    NSString *nsOrigins = origins_joined ? [NSString stringWithUTF8String:origins_joined] : @"";
    NSString *nsBack = back_label ? [NSString stringWithUTF8String:back_label] : @"Back";
    NSString *nsReload = reload_label ? [NSString stringWithUTF8String:reload_label] : @"Reload";
    NSString *nsClose = close_label ? [NSString stringWithUTF8String:close_label] : @"Close";

    NSURL *parsedURL = nsUrl ? [NSURL URLWithString:nsUrl] : nil;
    if (parsedURL == nil) {
        return 0;
    }
    NSArray<NSString *> *origins = [nsOrigins componentsSeparatedByString:@"\n"];
    if (!hg_sb_url_allowed(parsedURL, origins, YES)) {
        return 0;
    }

    void (^presentBlock)(void) = ^{
        HGSourceBrowserController *existing = gCurrentBrowser;
        void (^presentNew)(void) = ^{
            UIViewController *presenter = hg_sb_top_presenter();
            if (presenter == nil) {
                return;
            }
            HGSourceBrowserController *vc = [[HGSourceBrowserController alloc] init];
            vc.sourceTitle = nsTitle;
            vc.initialURL = parsedURL;
            vc.allowedOrigins = origins;
            vc.backLabel = nsBack;
            vc.reloadLabel = nsReload;
            vc.closeLabel = nsClose;
            vc.modalPresentationStyle = UIModalPresentationFullScreen;
            gCurrentBrowser = vc;
            [presenter presentViewController:vc animated:YES completion:nil];
        };

        if (existing != nil && existing.presentingViewController != nil) {
            [existing detachObserversAndCleanup];
            [existing dismissViewControllerAnimated:NO completion:presentNew];
        } else {
            presentNew();
        }
    };

    if ([NSThread isMainThread]) {
        presentBlock();
    } else {
        dispatch_async(dispatch_get_main_queue(), presentBlock);
    }
    return 1;
}

void hghubx_ios_close_source_browser(void) {
    void (^closeBlock)(void) = ^{
        HGSourceBrowserController *existing = gCurrentBrowser;
        gCurrentBrowser = nil;
        if (existing != nil && existing.presentingViewController != nil) {
            [existing detachObserversAndCleanup];
            [existing dismissViewControllerAnimated:YES completion:nil];
        }
    };
    if ([NSThread isMainThread]) {
        closeBlock();
    } else {
        dispatch_async(dispatch_get_main_queue(), closeBlock);
    }
}
