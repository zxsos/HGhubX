#import <Foundation/Foundation.h>
#import <WebKit/WebKit.h>

typedef void (*hghubx_macos_eval_cb)(void *ctx, const char *result_utf8);

void hghubx_macos_eval_js(
    void *wk_webview,
    const char *script_utf8,
    void *ctx,
    hghubx_macos_eval_cb cb
) {
    if (cb == NULL) {
        return;
    }
    if (wk_webview == NULL || script_utf8 == NULL) {
        cb(ctx, NULL);
        return;
    }
    WKWebView *webView = (__bridge WKWebView *)wk_webview;
    NSString *script = [NSString stringWithUTF8String:script_utf8];
    if (script == nil) {
        cb(ctx, NULL);
        return;
    }
    dispatch_async(dispatch_get_main_queue(), ^{
        [webView evaluateJavaScript:script completionHandler:^(id result, NSError *error) {
            if (error != nil || ![result isKindOfClass:[NSString class]]) {
                cb(ctx, NULL);
                return;
            }
            NSString *str = (NSString *)result;
            cb(ctx, [str UTF8String]);
        }];
    });
}
