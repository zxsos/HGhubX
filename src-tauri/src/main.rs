#![cfg_attr(all(not(debug_assertions), target_os = "windows"), windows_subsystem = "windows")]

fn main() {
    // Linux 混合显卡（Intel / AMD 核显 + NVIDIA 独显）机器上，WebKitGTK 的 GL 合成在核显侧，
    // 而 GStreamer 默认选中 NVDEC 在 NVIDIA 独显侧，唤醒 18W 独显并产生 cudadownload →
    // videoconvert → glupload 跨 GPU 逐帧拷贝，引发发热与卡顿。
    // 先探测本机是否具备对应核显 VA-API 驱动与 GStreamer VA 插件，确认可用后再降级 NVDEC
    // 并优先核显 VA 解码，避免缺失 VA-API 的机器静默回退至 100% CPU 软解。
    // 注：在无硬件 AV1 解码的旧核显（如 Intel TigerLake-H 无 vaav1dec）上，仍降级 nvav1dec:0，
    // 罕见 AV1 流宁可走轻量 CPU 解码（dav1ddec/av1dec）也不唤醒 18W 独显；支持 vaav1dec 的
    // 新核显（Intel Arc / Gen12.5+、AMD RDNA3+）则直接命中 vaav1dec:MAX。
    #[cfg(all(target_os = "linux", not(target_env = "ohos")))]
    linux_gpu::configure_optimus_decoder_ranks();

    hghubx_lib::run()
}

#[cfg(all(target_os = "linux", not(target_env = "ohos")))]
mod linux_gpu {
    use std::path::{Path, PathBuf};

    #[derive(Clone, Copy)]
    struct HybridIgpu {
        intel: bool,
        amd: bool,
    }

    #[derive(Clone, Copy)]
    enum VaPluginKind {
        /// Modern `gst-plugins-bad` `va` plugin (`libgstva.so`, zero-copy DMA-BUF).
        GstVa,
        /// Legacy `gstreamer-vaapi` plugin (`libgstvaapi.so`).
        GstVaapi,
    }

    const GST_VA_RANK_VALUE: &str = concat!(
        "nvh264dec:0,nvh265dec:0,nvvp9dec:0,nvvp8dec:0,nvav1dec:0,",
        "nvh264sldec:0,nvh265sldec:0,nvvp9sldec:0,nvvp8sldec:0,nvav1sldec:0,",
        "vah264dec:MAX,vah265dec:MAX,vavp9dec:MAX,vavp8dec:MAX,vaav1dec:MAX",
    );

    const GST_VAAPI_RANK_VALUE: &str = concat!(
        "nvh264dec:0,nvh265dec:0,nvvp9dec:0,nvvp8dec:0,nvav1dec:0,",
        "nvh264sldec:0,nvh265sldec:0,nvvp9sldec:0,nvvp8sldec:0,nvav1sldec:0,",
        "vaapih264dec:MAX,vaapih265dec:MAX,vaapivp9dec:MAX,vaapivp8dec:MAX,vaapiav1dec:MAX",
    );

    const DEFAULT_GST_PLUGIN_DIRS: &[&str] = &[
        "/usr/lib/x86_64-linux-gnu/gstreamer-1.0",
        "/usr/lib/aarch64-linux-gnu/gstreamer-1.0",
        "/usr/lib64/gstreamer-1.0",
        "/usr/lib/gstreamer-1.0",
        "/usr/local/lib64/gstreamer-1.0",
        "/usr/local/lib/gstreamer-1.0",
        "/lib/x86_64-linux-gnu/gstreamer-1.0",
        "/lib64/gstreamer-1.0",
        "/run/current-system/sw/lib/gstreamer-1.0",
    ];

    const DEFAULT_DRI_DIRS: &[&str] = &[
        "/usr/lib/x86_64-linux-gnu/dri",
        "/usr/lib/aarch64-linux-gnu/dri",
        "/usr/lib64/dri",
        "/usr/lib/dri",
        "/usr/local/lib64/dri",
        "/usr/local/lib/dri",
        "/lib/x86_64-linux-gnu/dri",
        "/lib64/dri",
        "/run/opengl-driver/lib/dri",
    ];

    pub(super) fn configure_optimus_decoder_ranks() {
        // 用户已显式设置时不做任何干预，保留覆盖能力
        if std::env::var_os("GST_PLUGIN_FEATURE_RANK").is_some() {
            return;
        }
        let Some(igpu) = hybrid_igpu_with_nvidia() else {
            return;
        };
        if !has_igpu_va_driver(igpu) {
            return;
        }
        let Some(plugin) = detect_va_plugin() else {
            return;
        };
        let rank_value = match plugin {
            VaPluginKind::GstVa => GST_VA_RANK_VALUE,
            VaPluginKind::GstVaapi => GST_VAAPI_RANK_VALUE,
        };
        std::env::set_var("GST_PLUGIN_FEATURE_RANK", rank_value);
    }

    /// 检测「Intel (`0x8086`) 或 AMD (`0x1002`) 核显 + NVIDIA 独显」共存拓扑。
    fn hybrid_igpu_with_nvidia() -> Option<HybridIgpu> {
        if !Path::new("/sys/module/nvidia").exists() {
            return None;
        }
        let rd = std::fs::read_dir("/sys/class/drm").ok()?;
        let mut intel = false;
        let mut amd = false;
        for entry in rd.flatten() {
            let Ok(vendor) = std::fs::read_to_string(entry.path().join("device/vendor")) else {
                continue;
            };
            let v = vendor.trim();
            if v.eq_ignore_ascii_case("0x8086") {
                intel = true;
            } else if v.eq_ignore_ascii_case("0x1002") {
                amd = true;
            }
        }
        (intel || amd).then_some(HybridIgpu { intel, amd })
    }

    fn collect_search_dirs(env_vars: &[&str], defaults: &[&str]) -> Vec<PathBuf> {
        let mut dirs = Vec::new();
        for name in env_vars {
            if let Some(val) = std::env::var_os(name) {
                for dir in std::env::split_paths(&val) {
                    if !dir.as_os_str().is_empty() {
                        dirs.push(dir);
                    }
                }
            }
        }
        for dir in defaults {
            dirs.push(PathBuf::from(dir));
        }
        dirs
    }

    /// 零子进程检查本机是否安装了对应核显的 VA-API 驱动（`*_drv_video.so`）。
    fn has_igpu_va_driver(igpu: HybridIgpu) -> bool {
        let dirs = collect_search_dirs(&["LIBVA_DRIVERS_PATH"], DEFAULT_DRI_DIRS);
        if let Ok(explicit) = std::env::var("LIBVA_DRIVER_NAME") {
            let driver = explicit.trim();
            if !driver.is_empty() {
                // 用户显式选用 nvidia-vaapi-driver 时不降级 NVDEC
                if driver.eq_ignore_ascii_case("nvidia") {
                    return false;
                }
                let filename = format!("{driver}_drv_video.so");
                return dirs.iter().any(|dir| dir.join(&filename).exists());
            }
        }
        let mut candidates: Vec<&str> = Vec::with_capacity(4);
        if igpu.intel {
            candidates.push("iHD_drv_video.so");
            candidates.push("i965_drv_video.so");
        }
        if igpu.amd {
            candidates.push("radeonsi_drv_video.so");
            candidates.push("r600_drv_video.so");
        }
        dirs.iter()
            .any(|dir| candidates.iter().any(|file| dir.join(file).exists()))
    }

    /// 零子进程检查本机 GStreamer VA 插件（优先现代 `libgstva.so`，回退 `libgstvaapi.so`）。
    fn detect_va_plugin() -> Option<VaPluginKind> {
        let dirs = collect_search_dirs(
            &[
                "GST_PLUGIN_PATH_1_0",
                "GST_PLUGIN_PATH",
                "GST_PLUGIN_SYSTEM_PATH_1_0",
                "GST_PLUGIN_SYSTEM_PATH",
            ],
            DEFAULT_GST_PLUGIN_DIRS,
        );
        if dirs.iter().any(|dir| dir.join("libgstva.so").exists()) {
            return Some(VaPluginKind::GstVa);
        }
        if dirs.iter().any(|dir| dir.join("libgstvaapi.so").exists()) {
            return Some(VaPluginKind::GstVaapi);
        }
        None
    }
}
