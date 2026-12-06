fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref().ok() == Some("ios") {
        println!("cargo:rerun-if-changed=src/ios_duo_fold.m");
        println!("cargo:rerun-if-changed=src/ios_file_open.m");
        println!("cargo:rerun-if-changed=src/ios_media_session.m");
        println!("cargo:rerun-if-changed=src/ios_source_browser.m");
        cc::Build::new()
            .file("src/ios_duo_fold.m")
            .flag("-fobjc-arc")
            .compile("hghubx_ios_duo_fold");
        cc::Build::new()
            .file("src/ios_file_open.m")
            .flag("-fobjc-arc")
            .compile("hghubx_ios_file_open");
        cc::Build::new()
            .file("src/ios_media_session.m")
            .flag("-fobjc-arc")
            .compile("hghubx_ios_media_session");
        cc::Build::new()
            .file("src/ios_source_browser.m")
            .flag("-fobjc-arc")
            .compile("hghubx_ios_source_browser");
        println!("cargo:rustc-link-lib=framework=AVFoundation");
        println!("cargo:rustc-link-lib=framework=AVFAudio");
        println!("cargo:rustc-link-lib=framework=WebKit");
    }
    tauri_build::build()
}
