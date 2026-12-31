import assert from "node:assert/strict";
import test from "node:test";
import { hasRustInlineTests } from "../src/rust-layout.ts";

const ripgrepEscape = `use std::ffi::OsStr;

use bstr::{ByteSlice, ByteVec};

/// Escapes arbitrary bytes into a human readable string.
///
/// \`\`\`
/// use grep_cli::escape;
///
/// assert_eq!(r"foo\\nbar\\xFFbaz", escape(b"foo\\nbar\\xFFbaz"));
/// \`\`\`
pub fn escape(bytes: &[u8]) -> String {
    bytes.escape_bytes().to_string()
}

pub fn unescape(s: &str) -> Vec<u8> {
    Vec::unescape_bytes(s)
}

#[cfg(test)]
mod tests {
    use super::{escape, unescape};

    fn b(bytes: &'static [u8]) -> Vec<u8> {
        bytes.to_vec()
    }

    #[test]
    fn empty() {
        assert_eq!(b(b""), unescape(r""));
        assert_eq!(r"", escape(b""));
    }

    #[test]
    fn backslash() {
        assert_eq!(b(b"\\\\"), unescape(r"\\\\"));
        assert_eq!(r"\\\\", escape(b"\\\\"));
    }
}
`;

const ripgrepHuman = `#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ParseSizeError {
    original: String,
}

pub fn parse_human_readable_size(size: &str) -> Result<u64, ParseSizeError> {
    let digits_end =
        size.as_bytes().iter().take_while(|&b| b.is_ascii_digit()).count();
    let (digits, suffix) = size.split_at(digits_end);
    if digits.is_empty() {
        return Err(ParseSizeError { original: size.to_string() });
    }
    let value = digits.parse::<u64>().unwrap_or(0);
    if suffix.is_empty() {
        return Ok(value);
    }
    match suffix {
        "K" => Ok(value * (1 << 10)),
        "M" => Ok(value * (1 << 20)),
        "G" => Ok(value * (1 << 30)),
        _ => Err(ParseSizeError { original: size.to_string() }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn suffix_none() {
        let x = parse_human_readable_size("123").unwrap();
        assert_eq!(123, x);
    }

    #[test]
    fn invalid_empty() {
        assert!(parse_human_readable_size("").is_err());
    }
}
`;

test("detects ripgrep escape.rs and human.rs inline tests without treating production code as tests", () => {
  assert.equal(hasRustInlineTests(ripgrepEscape), true);
  assert.equal(hasRustInlineTests(ripgrepHuman), true);
  const productionOnly = ripgrepEscape.slice(0, ripgrepEscape.indexOf("#[cfg(test)]"));
  assert.equal(hasRustInlineTests(productionOnly), false);
});

test("ignores strings, raw strings, byte strings, doc comments and nested comments", () => {
  const source = `
const A: &str = "#[test] fn fake() {}";
const B: &str = r#"#[test] fn fake() {}"#;
const C: &str = r##"#[tokio::test] async fn fake() {}"##;
const D: &[u8] = b"#[test]";
const E: &[u8] = br#"#[async_std::test]"#;
/// #[test]
/// fn documented_fake() {}
// #[test]
/* #[test] /* #[tokio::test] */ */
pub fn production() {}
`;
  assert.equal(hasRustInlineTests(source), false);
});

test("ignores cfg(test) helper-only modules and non-test attributes", () => {
  const source = `
#[cfg(test)]
mod helpers {
    pub fn fixture() -> u8 { 1 }
}

#[cfg(test)]
mod tests {
    fn helper() -> u8 { 1 }
}

#[allow(dead_code)]
#[derive(Debug)]
#[ignore]
#[should_panic]
#[test_helper]
#[cfg_attr(test, derive(Debug))]
#[cfg(not(test))]
#[tokio::main]
async fn production_code() {}

pub fn test_helper() {}

#[doc = "#[test]"]
mod documented {}
`;
  assert.equal(hasRustInlineTests(source), false);
});

test("detects common async test attributes and nested cfg(test) test functions", () => {
  assert.equal(hasRustInlineTests("#[tokio::test]\nasync fn works() {}"), true);
  assert.equal(hasRustInlineTests('#[tokio::test(flavor = "multi_thread")]\nasync fn works() {}'), true);
  assert.equal(hasRustInlineTests("#[async_std::test]\nasync fn works() {}"), true);
  assert.equal(hasRustInlineTests("#[actix_rt::test]\nasync fn works() {}"), true);
  assert.equal(hasRustInlineTests("#[rstest]\nfn works() {}"), true);
  assert.equal(hasRustInlineTests("#[wasm_bindgen_test]\nfn works() {}"), true);
  assert.equal(hasRustInlineTests("#[cfg_attr(test, test)]\nfn works() {}"), true);
  assert.equal(hasRustInlineTests(`
#[cfg(test)]
mod tests {
    use super::*;
    mod nested {
        #[test]
        fn real_test() {
            let value = "#[test]";
        }
    }
}
`), true);
});
