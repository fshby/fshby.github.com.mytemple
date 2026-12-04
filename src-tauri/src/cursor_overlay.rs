// cursor_overlay.rs — 录屏帧叠加鼠标光标
//
// 背景：xcap 在 Windows 的 DXGI Desktop Duplication 后端不捕获光标
// （xcap 官方注释：Windows duplication does not include the cursor），
// 其 WGC 后端又把 SetIsCursorCaptureEnabled 写死为 false。
// 因此仅靠 xcap 无论用哪个后端都拿不到鼠标，必须在抓到的 RGBA 帧上
// 用 Win32 API 读取当前光标形状并自行合成。
//
// 本模块只在录制帧编码前调用，截图（capture_primary_display_png）不走这里，
// 保证静态截图仍然是无光标的原始画面。

use windows::Win32::Foundation::POINT;
use windows::Win32::Graphics::Gdi::{
    CreateCompatibleDC, DeleteDC, DeleteObject, GetDIBits, GetObjectW, SelectObject, BITMAP,
    BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HBITMAP,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetCursorInfo, GetIconInfo, CURSORINFO, CURSORINFO_FLAGS, ICONINFO,
};

/// 当前光标位图（32bpp BGRA，自上而下）+ 在帧坐标系中的左上角位置。
pub struct CursorImage {
    pub pixels: Vec<u8>,
    pub w: u32,
    pub h: u32,
    pub left: i32,
    pub top: i32,
}

/// 读取当前光标并换算到帧坐标。
/// origin_x/origin_y：主显示器左上角在虚拟桌面中的坐标。
/// 光标隐藏或读取失败时返回 None（此时帧保持原样）。
pub fn capture_cursor(origin_x: i32, origin_y: i32) -> Option<CursorImage> {
    unsafe {
        let mut ci = CURSORINFO {
            cbSize: std::mem::size_of::<CURSORINFO>() as u32,
            flags: CURSORINFO_FLAGS(0),
            hCursor: Default::default(),
            ptScreenPos: POINT { x: 0, y: 0 },
        };
        // CURSOR_SHOWING = 0x1
        if GetCursorInfo(&mut ci).is_err() || ci.flags.0 & 0x1 == 0 || ci.hCursor.0.is_null() {
            return None;
        }

        let mut info = ICONINFO {
            fIcon: Default::default(),
            xHotspot: 0,
            yHotspot: 0,
            hbmMask: Default::default(),
            hbmColor: Default::default(),
        };
        if GetIconInfo(ci.hCursor.into(), &mut info).is_err() {
            return None;
        }

        let result = read_cursor_bitmap(&info);
        // GetIconInfo 产生的位图副本由调用方销毁
        if !info.hbmColor.0.is_null() {
            let _ = DeleteObject(info.hbmColor.into());
        }
        if !info.hbmMask.0.is_null() {
            let _ = DeleteObject(info.hbmMask.into());
        }
        let (w, h, pixels) = result?;
        if w == 0 || h == 0 {
            return None;
        }
        Some(CursorImage {
            pixels,
            w,
            h,
            left: ci.ptScreenPos.x - origin_x - info.xHotspot as i32,
            top: ci.ptScreenPos.y - origin_y - info.yHotspot as i32,
        })
    }
}

/// 把 BGRA 光标像素按 alpha 混合到 RGBA 帧（原地修改，裁剪到帧边界外部分）。
/// left/top 为光标左上角在目标帧中的坐标。
pub fn blend_in_place(
    rgba: &mut [u8],
    frame_w: u32,
    frame_h: u32,
    cursor: &CursorImage,
    left: i32,
    top: i32,
) {
    let fw = frame_w as i32;
    let fh = frame_h as i32;
    let cw = cursor.w as i32;
    let ch = cursor.h as i32;
    for cy in 0..ch {
        let fy = top + cy;
        if fy < 0 || fy >= fh {
            continue;
        }
        for cx in 0..cw {
            let fx = left + cx;
            if fx < 0 || fx >= fw {
                continue;
            }
            let si = ((cy as usize) * (cw as usize) + cx as usize) * 4;
            let a = cursor.pixels[si + 3] as u32;
            if a == 0 {
                continue;
            }
            let di = ((fy as usize) * (frame_w as usize) + fx as usize) * 4;
            if a == 255 {
                rgba[di] = cursor.pixels[si + 2]; // BGR → RGB
                rgba[di + 1] = cursor.pixels[si + 1];
                rgba[di + 2] = cursor.pixels[si];
                rgba[di + 3] = 255;
            } else {
                let a = a as u16;
                let inv = 255 - a;
                for k in 0..3 {
                    let src = cursor.pixels[si + (2 - k)] as u16;
                    let dst = rgba[di + k] as u16;
                    rgba[di + k] = ((src * a + dst * inv) / 255) as u8;
                }
                let dst_a = rgba[di + 3] as u16;
                rgba[di + 3] = ((255 * a + dst_a * inv) / 255) as u8;
            }
        }
    }
}

/// 用指定位深把位图读成「自上而下」的紧凑行缓冲。
/// bit_count=32 → 每行 w*4 字节 BGRA；bit_count=1 → 每行 ((w+31)/32)*4 字节。
unsafe fn read_dib_rows(hbm: HBITMAP, bit_count: u16) -> Option<(u32, u32, Vec<u8>)> {
    let mut bm = BITMAP {
        bmType: 0,
        bmWidth: 0,
        bmHeight: 0,
        bmWidthBytes: 0,
        bmPlanes: 0,
        bmBitsPixel: 0,
        bmBits: std::ptr::null_mut(),
    };
    if GetObjectW(
        hbm.into(),
        std::mem::size_of::<BITMAP>() as i32,
        Some(&mut bm as *mut _ as *mut _),
    ) <= 0
    {
        return None;
    }
    let w = bm.bmWidth as u32;
    let h = bm.bmHeight as u32;
    if w == 0 || h == 0 {
        return None;
    }
    let stride = if bit_count == 1 {
        ((w + 31) / 32) * 4
    } else {
        w * 4
    };

    let hdc = CreateCompatibleDC(None);
    if hdc.is_invalid() {
        return None;
    }
    let old = SelectObject(hdc, hbm.into());
    let bmi = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: w as i32,
            biHeight: h as i32,
            biPlanes: 1,
            biBitCount: bit_count,
            biCompression: BI_RGB.0,
            biSizeImage: 0,
            biXPelsPerMeter: 0,
            biYPelsPerMeter: 0,
            biClrUsed: 0,
            biClrImportant: 0,
        },
        bmiColors: [Default::default(); 1],
    };
    let mut bits = vec![0u8; (stride * h) as usize];
    let lines = GetDIBits(
        hdc,
        hbm,
        0,
        h,
        Some(bits.as_mut_ptr() as *mut _),
        &bmi as *const _ as *mut _,
        DIB_RGB_COLORS,
    );
    if !old.is_invalid() {
        let _ = SelectObject(hdc, old);
    }
    let _ = DeleteDC(hdc);
    if lines == 0 {
        return None;
    }

    // GetDIBits 自底向上返回行，翻转为自上而下（与 xcap 帧一致）。
    let stride_usize = stride as usize;
    for y in 0..(h as usize / 2) {
        let a = y * stride_usize;
        let b = (h as usize - 1 - y) * stride_usize;
        let (head, tail) = bits.split_at_mut(b);
        head[a..a + stride_usize].swap_with_slice(&mut tail[0..stride_usize]);
    }
    Some((w, h, bits))
}

/// 读取光标位图为 32bpp BGRA 像素（自上而下）。
/// 同时正确处理彩色光标与单色光标（AND/XOR 双位面）——旧实现只读 hbmMask
/// 上半部分且不做 AND 透明合成，I-beam / 十字等常见单色光标会不可见或变黑块。
unsafe fn read_cursor_bitmap(info: &ICONINFO) -> Option<(u32, u32, Vec<u8>)> {
    let has_color = !info.hbmColor.0.is_null();
    let (w, mask_total_h, mask) = read_dib_rows(info.hbmMask, 1)?;
    let mask_stride = ((w + 31) / 32) * 4;

    if has_color {
        let (cw, h, mut pixels) = read_dib_rows(info.hbmColor, 32)?;
        if cw != w || h != mask_total_h {
            return None;
        }
        // AND 位=1 表示透明；彩色位图 alpha 为 0 时补 255，避免整枚光标被 blend 跳过。
        for y in 0..h as usize {
            for x in 0..w as usize {
                let m = mask[y * mask_stride as usize + x / 8];
                let and_set = ((m >> (7 - (x % 8))) & 1) == 1;
                let di = (y * w as usize + x) * 4;
                if and_set {
                    pixels[di + 3] = 0;
                } else if pixels[di + 3] == 0 {
                    pixels[di + 3] = 255;
                }
            }
        }
        return Some((w, h, pixels));
    }

    // 单色光标：hbmMask 高 2h，上半 AND、下半 XOR（均已翻转为自上而下）。
    let h = mask_total_h / 2;
    if h == 0 {
        return None;
    }
    let mut pixels = vec![0u8; (w as usize) * (h as usize) * 4];
    for y in 0..h as usize {
        for x in 0..w as usize {
            let mi = y * mask_stride as usize + x / 8;
            let shift = 7 - (x % 8);
            let and_bit = (mask[mi] >> shift) & 1;
            let xor_bit = (mask[h as usize * mask_stride as usize + mi] >> shift) & 1;
            let di = (y * w as usize + x) * 4;
            if and_bit == 1 {
                pixels[di + 3] = 0; // 透明
            } else {
                let v = if xor_bit == 1 { 255 } else { 0 };
                pixels[di] = v;
                pixels[di + 1] = v;
                pixels[di + 2] = v;
                pixels[di + 3] = 255;
            }
        }
    }
    Some((w, h, pixels))
}
