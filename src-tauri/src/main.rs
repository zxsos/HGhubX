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
    use std::collections::{HashMap, HashSet};
    use std::path::{Path, PathBuf};

    #[derive(Clone, Copy)]
    struct HybridIgpu {
        intel: bool,
        amd: bool,
        render_node: Option<u32>,
        render128_is_nvidia: bool,
    }

    #[derive(Clone, Copy)]
    enum VaPluginKind {
        /// Modern `gst-plugins-bad` `va` plugin (`libgstva.so`, zero-copy DMA-BUF).
        GstVa,
        /// Legacy `gstreamer-vaapi` plugin (`libgstvaapi.so`).
        GstVaapi,
    }

    const NV_DISABLE_RANKS: &str = concat!(
        "nvh264dec:0,nvh265dec:0,nvvp9dec:0,nvvp8dec:0,nvav1dec:0,",
        "nvh264sldec:0,nvh265sldec:0,nvvp9sldec:0,nvvp8sldec:0,nvav1sldec:0",
    );

    const GST_VA_DEFAULT_RANKS: &str =
        "vah264dec:MAX,vah265dec:MAX,vavp9dec:MAX,vavp8dec:MAX,vaav1dec:MAX";

    const GST_VAAPI_DEFAULT_RANKS: &str =
        "vaapih264dec:MAX,vaapih265dec:MAX,vaapivp9dec:MAX,vaapivp8dec:MAX,vaapiav1dec:MAX";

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
        // 用户已显式设置或启用 NVIDIA PRIME 渲染卸载时不做干预，保留覆盖与独显卸载能力
        if std::env::var_os("GST_PLUGIN_FEATURE_RANK").is_some()
            || std::env::var("__NV_PRIME_RENDER_OFFLOAD").is_ok_and(|v| {
                let trimmed = v.trim();
                !trimmed.is_empty() && trimmed != "0"
            })
        {
            return;
        }
        let Some(igpu) = hybrid_igpu_with_nvidia() else {
            return;
        };
        let dri_dirs = collect_dri_dirs();
        if !has_igpu_va_driver(igpu, &dri_dirs) {
            return;
        }
        let Some(plugin) = detect_va_plugin() else {
            return;
        };
        let rank_value = build_rank_value(plugin, igpu, &dri_dirs);
        std::env::set_var("GST_PLUGIN_FEATURE_RANK", rank_value);
    }

    fn build_rank_value(plugin: VaPluginKind, igpu: HybridIgpu, dri_dirs: &[PathBuf]) -> String {
        match plugin {
            VaPluginKind::GstVaapi => format!("{NV_DISABLE_RANKS},{GST_VAAPI_DEFAULT_RANKS}"),
            VaPluginKind::GstVa => match igpu.render_node {
                Some(n) if n != 128 => {
                    let node_ranks = format!(
                        "varenderD{n}h264dec:MAX,varenderD{n}h265dec:MAX,varenderD{n}vp9dec:MAX,varenderD{n}vp8dec:MAX,varenderD{n}av1dec:MAX"
                    );
                    // 当 NVIDIA 占 renderD128 且未装 nvidia-vaapi-driver 时，部分 GStreamer 版本会跳过
                    // renderD128 将核显注册为默认 va*dec，另一些版本仍命名为 varenderD<N>*；双列可两头兜底，
                    // 而装了 nvidia_drv_video.so 时只提权 varenderD<N>* 避免误提权独显。
                    if igpu.render128_is_nvidia && !has_nvidia_va_driver(dri_dirs) {
                        format!("{NV_DISABLE_RANKS},{node_ranks},{GST_VA_DEFAULT_RANKS}")
                    } else {
                        format!("{NV_DISABLE_RANKS},{node_ranks}")
                    }
                }
                _ => format!("{NV_DISABLE_RANKS},{GST_VA_DEFAULT_RANKS}"),
            },
        }
    }

    fn parse_digits_suffix(name: &str, prefix: &str) -> Option<u32> {
        let rest = name.strip_prefix(prefix)?;
        (!rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit()))
            .then(|| rest.parse::<u32>().ok())
            .flatten()
    }

    fn find_render_node(card_path: &Path, by_dev: &HashMap<PathBuf, u32>) -> Option<u32> {
        if let Ok(rd) = std::fs::read_dir(card_path.join("device/drm")) {
            for entry in rd.flatten() {
                if let Some(name) = entry.file_name().to_str() {
                    if let Some(n) = parse_digits_suffix(name, "renderD") {
                        return Some(n);
                    }
                }
            }
        }
        std::fs::canonicalize(card_path.join("device"))
            .ok()
            .and_then(|dev| by_dev.get(&dev).copied())
    }

    /// 检测「核显实际驱动显示 + NVIDIA 独显」的 Optimus 混合拓扑，避免台式机/MUX 独显直连误禁 NVDEC。
    fn hybrid_igpu_with_nvidia() -> Option<HybridIgpu> {
        if !Path::new("/sys/module/nvidia").exists() {
            return None;
        }
        let drm = Path::new("/sys/class/drm");
        let rd = std::fs::read_dir(drm).ok()?;
        let mut cards: Vec<(String, PathBuf)> = Vec::new();
        let mut connected_cards: HashSet<String> = HashSet::new();
        let mut render_by_dev: HashMap<PathBuf, u32> = HashMap::new();

        for entry in rd.flatten() {
            let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            let path = entry.path();
            if parse_digits_suffix(&name, "card").is_some() {
                cards.push((name, path));
            } else if let Some(n) = parse_digits_suffix(&name, "renderD") {
                if let Ok(dev) = std::fs::canonicalize(path.join("device")) {
                    render_by_dev.insert(dev, n);
                }
            } else if let Some((card_name, _)) = name.split_once('-') {
                if parse_digits_suffix(card_name, "card").is_some()
                    && std::fs::read_to_string(path.join("status"))
                        .is_ok_and(|s| s.trim().eq_ignore_ascii_case("connected"))
                {
                    connected_cards.insert(card_name.to_owned());
                }
            }
        }

        let any_connected = !connected_cards.is_empty();
        let mut intel = false;
        let mut amd = false;
        let mut best_rank: u8 = 0;
        let mut best_render: Option<u32> = None;

        for (name, path) in cards {
            let Ok(vendor) = std::fs::read_to_string(path.join("device/vendor")) else {
                continue;
            };
            let v = vendor.trim();
            let is_intel = v.eq_ignore_ascii_case("0x8086");
            let is_amd = v.eq_ignore_ascii_case("0x1002");
            if !is_intel && !is_amd {
                continue;
            }
            let connected = connected_cards.contains(&name);
            let boot_vga = std::fs::read_to_string(path.join("device/boot_vga"))
                .is_ok_and(|s| s.trim() == "1");
            let drives_display = if any_connected { connected } else { boot_vga };
            if !drives_display {
                continue;
            }
            intel |= is_intel;
            amd |= is_amd;
            let rank = u8::from(connected) * 2 + u8::from(boot_vga) + 1;
            if rank > best_rank {
                best_rank = rank;
                best_render = find_render_node(&path, &render_by_dev);
            }
        }

        let render128_is_nvidia = std::fs::read_to_string(drm.join("renderD128/device/vendor"))
            .is_ok_and(|v| v.trim().eq_ignore_ascii_case("0x10de"));

        (intel || amd).then_some(HybridIgpu {
            intel,
            amd,
            render_node: best_render,
            render128_is_nvidia,
        })
    }

    fn push_env_paths(dirs: &mut Vec<PathBuf>, val: &std::ffi::OsStr) {
        for dir in std::env::split_paths(val) {
            if !dir.as_os_str().is_empty() {
                dirs.push(dir);
            }
        }
    }

    fn collect_dri_dirs() -> Vec<PathBuf> {
        let mut dirs = Vec::new();
        if let Some(val) = std::env::var_os("LIBVA_DRIVERS_PATH") {
            push_env_paths(&mut dirs, &val);
        }
        for dir in DEFAULT_DRI_DIRS {
            dirs.push(PathBuf::from(dir));
        }
        dirs
    }

    fn has_nvidia_va_driver(dirs: &[PathBuf]) -> bool {
        dirs.iter()
            .any(|dir| dir.join("nvidia_drv_video.so").exists())
    }

    /// 零子进程检查本机是否安装了对应核显的 VA-API 驱动（`*_drv_video.so`）。
    fn has_igpu_va_driver(igpu: HybridIgpu, dirs: &[PathBuf]) -> bool {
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
    /// 遵循 GStreamer 语义：`GST_PLUGIN_SYSTEM_PATH_1_0` / `GST_PLUGIN_SYSTEM_PATH` 即使为空串也覆盖默认系统目录。
    fn detect_va_plugin() -> Option<VaPluginKind> {
        let mut dirs = Vec::new();
        for name in ["GST_PLUGIN_PATH_1_0", "GST_PLUGIN_PATH"] {
            if let Some(val) = std::env::var_os(name) {
                push_env_paths(&mut dirs, &val);
            }
        }
        if let Some(sys_val) = std::env::var_os("GST_PLUGIN_SYSTEM_PATH_1_0")
            .or_else(|| std::env::var_os("GST_PLUGIN_SYSTEM_PATH"))
        {
            push_env_paths(&mut dirs, &sys_val);
        } else {
            for dir in DEFAULT_GST_PLUGIN_DIRS {
                dirs.push(PathBuf::from(dir));
            }
        }
        if dirs.iter().any(|dir| dir.join("libgstva.so").exists()) {
            return Some(VaPluginKind::GstVa);
        }
        if dirs.iter().any(|dir| dir.join("libgstvaapi.so").exists()) {
            return Some(VaPluginKind::GstVaapi);
        }
        None
    }
}
