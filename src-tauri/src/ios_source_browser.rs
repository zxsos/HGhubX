//! iOS isolated in-app WKWebView modal browser (`WKWebsiteDataStore.nonPersistentDataStore`, zero IPC).

use std::ffi::{c_char, CString};

extern "C" {
    fn hghubx_ios_open_source_browser(
        title: *const c_char,
        url: *const c_char,
        origins_joined: *const c_char,
        back_label: *const c_char,
        reload_label: *const c_char,
        close_label: *const c_char,
    ) -> std::ffi::c_int;
    fn hghubx_ios_close_source_browser();
}

fn to_cstring_lossy(raw: &str) -> CString {
    let cleaned: Vec<u8> = raw.bytes().filter(|&b| b != 0).collect();
    CString::new(cleaned).unwrap_or_default()
}

pub(crate) fn open(
    title: &str,
    url: &str,
    allowed_origins: &[String],
    back_label: &str,
    reload_label: &str,
    close_label: &str,
) -> Result<(), String> {
    let c_title = to_cstring_lossy(title);
    let c_url = to_cstring_lossy(url);
    let joined = allowed_origins.join("\n");
    let c_origins = to_cstring_lossy(&joined);
    let c_back = to_cstring_lossy(back_label);
    let c_reload = to_cstring_lossy(reload_label);
    let c_close = to_cstring_lossy(close_label);

    let ok = unsafe {
        hghubx_ios_open_source_browser(
            c_title.as_ptr(),
            c_url.as_ptr(),
            c_origins.as_ptr(),
            c_back.as_ptr(),
            c_reload.as_ptr(),
            c_close.as_ptr(),
        )
    };
    if ok == 0 {
        return Err(crate::i18n_err::key("error.sourceBrowserOpenFailed"));
    }
    Ok(())
}

pub(crate) fn close() {
    unsafe {
        hghubx_ios_close_source_browser();
    }
}
