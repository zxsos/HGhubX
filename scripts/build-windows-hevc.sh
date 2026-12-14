#!/usr/bin/env bash
# SPDX-License-Identifier: 0BSD
# Standalone GPL FFmpeg executable. Cross-build on Linux with MinGW-w64 (POSIX),
# nasm, pkg-config and make. Keep the complete sources beside the binary.
set -euo pipefail
out=$(realpath -m "${1:-src-tauri/hevc}")
script=$(realpath "$0")
mkdir -p "$out/source"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
ff=ffmpeg-8.1.4
x264=x264-31e19f92f00c7003fa115047ce50978bc98c3a0d
fetch() {
  if [[ ! -f "$out/source/$1" ]]; then
    curl --fail --silent --show-error --location --proto '=https' --retry 3 "$2" -o "$tmp/$1"
    mv "$tmp/$1" "$out/source/$1"
  fi
  (cd "$out/source" && echo "$3  $1" | sha256sum -c -)
  tar -C "$tmp" -xf "$out/source/$1"
}
fetch "$ff.tar.xz" "https://ffmpeg.org/releases/$ff.tar.xz" 8155bdaf6640bfcec206d543a152832d1737a225eb64edf7d9e4f912f0f04bac
fetch "$x264.tar.gz" "https://code.videolan.org/videolan/x264/-/archive/${x264#x264-}/$x264.tar.gz" d053c9d86988d6bc78237ca5205865c5ddf99c98ef4cd9927eec8f6d388f6dd9
cross=x86_64-w64-mingw32
jobs=${JOBS:-4}
# Some MinGW packages only install the suffixed POSIX compiler. x264 also
# invokes the unqualified cross compiler during its configure probes.
ln -s "$(command -v "$cross-gcc-posix")" "$tmp/$cross-gcc"
export PATH="$tmp:$PATH"
cd "$tmp/$x264"
CC=$cross-gcc-posix ./configure --host=$cross --cross-prefix=$cross- --prefix="$tmp/prefix" \
  --enable-static --disable-cli --disable-opencl --bit-depth=8 --chroma-format=420
make -j"$jobs"
make install
cd "$tmp/$ff"
PKG_CONFIG_LIBDIR="$tmp/prefix/lib/pkgconfig" ./configure --target-os=mingw32 --arch=x86_64 \
  --enable-cross-compile --cross-prefix=$cross- --cc=$cross-gcc-posix --pkg-config=pkg-config \
  --pkg-config-flags=--static --extra-ldflags=-static --disable-debug --disable-doc --disable-autodetect \
  --disable-everything --disable-ffplay --disable-ffprobe --disable-devices --disable-hwaccels \
  --enable-gpl --enable-libx264 --enable-encoder=libx264 --enable-decoder=hevc,aac \
  --enable-parser=hevc,aac --enable-demuxer=mov --enable-muxer=mp4 --enable-filter=scale,format,transpose,hflip,vflip \
  --disable-network --enable-protocol=fd,pipe --enable-bsf=aac_adtstoasc
make -j"$jobs" ffmpeg.exe
$cross-objdump -p ffmpeg.exe | grep 'DLL Name:'
cp ffmpeg.exe "$out/ffmpeg.exe"
cp COPYING.GPLv2 "$out/COPYING.txt"
if [[ $script != "$out/source/build-windows-hevc.sh" ]]; then cp "$script" "$out/source/"; fi
cat > "$out/NOTICE.txt" <<EOF
FFmpeg 8.1.4 (FFmpeg developers) with $x264 (VideoLAN and contributors).
This independent executable is distributed under the GNU GPL v2 or later,
without warranty. See COPYING.txt and source/ for the unmodified upstream
sources and build script. HGhubX's license does not apply to these programs.
To rebuild offline from this directory, run bash source/build-windows-hevc.sh .
EOF
