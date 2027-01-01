//! Shared cover thumbnail resizing for the web source cover caches.
//!
//! Covers are only displayed at 48 CSS px, so new cache entries keep a
//! 256px-long-edge JPEG thumbnail instead of the original full-size image.
//! Decode failures fall back to the original bytes so a cover is never lost.

use std::io::Cursor;
use std::path::{Path, PathBuf};

use image::codecs::jpeg::JpegEncoder;
use image::imageops::FilterType;
use image::{DynamicImage, ImageReader, Rgb, RgbImage, RgbaImage};

use crate::hhpanda::cover::CoverReadError;

pub(crate) const THUMB_MAX_EDGE: u32 = 256;
pub(crate) const THUMB_JPEG_QUALITY: u8 = 82;
const UNSHARP_SIGMA: f32 = 0.8;
const UNSHARP_THRESHOLD: i32 = 1;
pub(crate) const THUMB_STEM_SUFFIX: &str = ".thumb";
pub(crate) const THUMB_EXT: &str = "jpg";
pub(crate) const THUMB_MIME: &str = "image/jpeg";

fn thumb_file_name(stem: &str) -> String {
    format!("{stem}{THUMB_STEM_SUFFIX}.{THUMB_EXT}")
}

/// Resizes `bytes` to a JPEG thumbnail with a 256px long edge (Lanczos3 +
/// light unsharp mask). Returns the original bytes untouched when the image
/// already fits within 256px or cannot be decoded.
pub(crate) fn resize_cover_bytes(bytes: &[u8]) -> Vec<u8> {
    match resize_to_thumb(bytes) {
        Ok(Some(thumb)) => thumb,
        Ok(None) => bytes.to_vec(),
        Err(error) => {
            log::warn!(
                "[cover-resize] decode/resize failed bytes={} keeping original: {error}",
                bytes.len()
            );
            bytes.to_vec()
        }
    }
}

fn resize_to_thumb(bytes: &[u8]) -> Result<Option<Vec<u8>>, image::ImageError> {
    // `decode` reads only the first frame for animated formats such as GIF.
    let reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(image::ImageError::IoError)?;
    let image = reader.decode()?;
    let (width, height) = (image.width(), image.height());
    if width.max(height) <= THUMB_MAX_EDGE {
        return Ok(None);
    }
    let flattened = flatten_on_white(&image.to_rgba8());
    let (new_width, new_height) = fit_long_edge(width, height, THUMB_MAX_EDGE);
    let resized = image::imageops::resize(&flattened, new_width, new_height, FilterType::Lanczos3);
    let sharpened = image::imageops::unsharpen(&resized, UNSHARP_SIGMA, UNSHARP_THRESHOLD);
    let mut out = Vec::new();
    JpegEncoder::new_with_quality(&mut out, THUMB_JPEG_QUALITY)
        .encode_image(&DynamicImage::ImageRgb8(sharpened))?;
    Ok(Some(out))
}

fn fit_long_edge(width: u32, height: u32, max_edge: u32) -> (u32, u32) {
    if width >= height {
        let scaled =
            (u64::from(height) * u64::from(max_edge) + u64::from(width) / 2) / u64::from(width);
        (max_edge, scaled.max(1) as u32)
    } else {
        let scaled =
            (u64::from(width) * u64::from(max_edge) + u64::from(height) / 2) / u64::from(height);
        (scaled.max(1) as u32, max_edge)
    }
}

fn flatten_on_white(image: &RgbaImage) -> RgbImage {
    let mut out = RgbImage::new(image.width(), image.height());
    for (source, target) in image.pixels().zip(out.pixels_mut()) {
        let alpha = u32::from(source[3]);
        let inverse = 255 - alpha;
        let blend =
            |channel: u8| -> u8 { ((u32::from(channel) * alpha + 255 * inverse + 127) / 255) as u8 };
        *target = Rgb([blend(source[0]), blend(source[1]), blend(source[2])]);
    }
    out
}

/// Atomically writes `<stem>.thumb.jpg` under `root`. A concurrent writer that
/// wins the rename is kept; only this attempt's temporary file is removed.
pub(crate) fn write_thumb_atomic(
    root: &Path,
    stem: &str,
    bytes: &[u8],
) -> std::io::Result<PathBuf> {
    std::fs::create_dir_all(root)?;
    let dest = root.join(thumb_file_name(stem));
    let tmp = root.join(format!(
        ".tmp_{}_{}.thumb",
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    if let Err(error) = std::fs::write(&tmp, bytes) {
        let _ = std::fs::remove_file(&tmp);
        return Err(error);
    }
    if let Err(error) = std::fs::rename(&tmp, &dest) {
        let _ = std::fs::remove_file(&tmp);
        if dest.is_file() {
            return Ok(dest);
        }
        return Err(error);
    }
    Ok(dest)
}

/// Reads a cover file under `root`:
/// - `<stem>.thumb.jpg` when `is_thumb` is true;
/// - for a legacy original request, the thumb when present, otherwise lazily
///   generates + writes it once; decode/write failures fall back to the
///   original bytes.
pub(crate) fn read_cover_file(
    root: &Path,
    stem: &str,
    ext: &str,
    original_mime: &'static str,
    is_thumb: bool,
    log_scope: &str,
) -> Result<(Vec<u8>, &'static str), CoverReadError> {
    let thumb_path = root.join(thumb_file_name(stem));
    if is_thumb {
        return read_exact(&thumb_path).map(|bytes| (bytes, THUMB_MIME));
    }
    match std::fs::read(&thumb_path) {
        Ok(bytes) => return Ok((bytes, THUMB_MIME)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            log::warn!("{log_scope} thumb read failed stem={stem}: {error}; trying original");
        }
    }
    let original_path = root.join(format!("{stem}.{ext}"));
    let original = match std::fs::read(&original_path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Err(CoverReadError::NotFound);
        }
        Err(error) => {
            log::warn!("{log_scope} read failed stem={stem} ext={ext}: {error}");
            return Err(CoverReadError::Io);
        }
    };
    let resized = resize_cover_bytes(&original);
    if resized == original {
        return Ok((original, original_mime));
    }
    match write_thumb_atomic(root, stem, &resized) {
        Ok(_) => Ok((resized, THUMB_MIME)),
        Err(error) => {
            log::warn!(
                "{log_scope} lazy thumb write failed stem={stem}: {error}; serving original"
            );
            Ok((original, original_mime))
        }
    }
}

fn read_exact(path: &Path) -> Result<Vec<u8>, CoverReadError> {
    match std::fs::read(path) {
        Ok(bytes) => Ok(bytes),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Err(CoverReadError::NotFound),
        Err(_) => Err(CoverReadError::Io),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{Delay, Frame, ImageFormat, Rgba};

    fn jpeg_fixture(width: u32, height: u32) -> Vec<u8> {
        let image = RgbImage::from_fn(width, height, |x, y| {
            Rgb([(x % 256) as u8, (y % 256) as u8, 128])
        });
        let mut out = Vec::new();
        JpegEncoder::new_with_quality(&mut out, 90)
            .encode_image(&DynamicImage::ImageRgb8(image))
            .unwrap();
        out
    }

    fn decode(bytes: &[u8]) -> DynamicImage {
        image::load_from_memory(bytes).expect("output must be a decodable JPEG")
    }

    #[test]
    fn resizes_long_edge_to_256_and_keeps_aspect_ratio() {
        let landscape = jpeg_fixture(1024, 512);
        let resized = resize_cover_bytes(&landscape);
        assert_ne!(resized, landscape);
        assert_eq!(&resized[..3], &[0xFF, 0xD8, 0xFF], "output must be JPEG");
        let image = decode(&resized);
        assert_eq!((image.width(), image.height()), (256, 128));

        let portrait = jpeg_fixture(400, 800);
        let resized = resize_cover_bytes(&portrait);
        let image = decode(&resized);
        assert_eq!((image.width(), image.height()), (128, 256));
    }

    #[test]
    fn image_at_or_below_256_keeps_original_bytes() {
        let small = jpeg_fixture(256, 100);
        assert_eq!(resize_cover_bytes(&small), small);
        let tiny = jpeg_fixture(64, 64);
        assert_eq!(resize_cover_bytes(&tiny), tiny);
    }

    #[test]
    fn transparent_pixels_are_flattened_onto_white() {
        let source = RgbaImage::from_pixel(300, 300, Rgba([0, 0, 0, 0]));
        let mut png = Vec::new();
        DynamicImage::ImageRgba8(source)
            .write_to(&mut Cursor::new(&mut png), ImageFormat::Png)
            .unwrap();
        let resized = resize_cover_bytes(&png);
        assert_ne!(resized, png);
        let image = decode(&resized).to_rgb8();
        assert_eq!((image.width(), image.height()), (256, 256));
        for pixel in image.pixels() {
            assert!(
                pixel[0] >= 245 && pixel[1] >= 245 && pixel[2] >= 245,
                "transparent area must flatten to white, got {pixel:?}"
            );
        }
    }

    #[test]
    fn animated_gif_uses_first_frame() {
        let first = RgbaImage::from_pixel(300, 300, Rgba([255, 0, 0, 255]));
        let second = RgbaImage::from_pixel(300, 300, Rgba([0, 0, 255, 255]));
        let mut gif = Vec::new();
        {
            let mut encoder = image::codecs::gif::GifEncoder::new(&mut gif);
            encoder
                .encode_frames([
                    Frame::from_parts(first, 0, 0, Delay::from_numer_denom_ms(100, 1)),
                    Frame::from_parts(second, 0, 0, Delay::from_numer_denom_ms(100, 1)),
                ])
                .unwrap();
        }
        let resized = resize_cover_bytes(&gif);
        assert_ne!(resized, gif);
        let image = decode(&resized).to_rgb8();
        assert_eq!((image.width(), image.height()), (256, 256));
        let center = image.get_pixel(128, 128);
        assert!(
            center[0] > 180 && center[1] < 80 && center[2] < 80,
            "first (red) frame expected, got {center:?}"
        );
    }

    #[test]
    fn corrupt_bytes_fall_back_to_original() {
        let truncated_jpeg = vec![0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, b'J', b'F', b'I', b'F'];
        assert_eq!(resize_cover_bytes(&truncated_jpeg), truncated_jpeg);
        let garbage = b"not an image at all".to_vec();
        assert_eq!(resize_cover_bytes(&garbage), garbage);
    }

    #[test]
    fn write_thumb_atomic_writes_thumb_without_leftover_tmp() {
        let dir = std::env::temp_dir().join(format!(
            "drplay-cover-resize-test-{}-write",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let path = write_thumb_atomic(&dir, "slug-a", b"thumb-bytes").unwrap();
        assert_eq!(path, dir.join("slug-a.thumb.jpg"));
        assert_eq!(std::fs::read(&path).unwrap(), b"thumb-bytes");
        let leftovers: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(Result::ok)
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name != "slug-a.thumb.jpg")
            .collect();
        assert!(leftovers.is_empty(), "unexpected files: {leftovers:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
