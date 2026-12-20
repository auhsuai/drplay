use crate::audio_editor::source::{parse_content_range, retry_after_ms};

#[test]
fn content_range_parser_validates_shapes() {
    assert_eq!(
        parse_content_range("bytes 0-99/1000"),
        Some((0, 99, Some(1000)))
    );
    assert_eq!(parse_content_range("bytes 10-9/10"), None);
    assert_eq!(parse_content_range("bytes 0-9/*"), Some((0, 9, None)));
    assert_eq!(parse_content_range("items 0-9/10"), None);
    assert_eq!(retry_after_ms(Some("2")), Some(2000));
    assert_eq!(retry_after_ms(Some("bad")), None);
}
