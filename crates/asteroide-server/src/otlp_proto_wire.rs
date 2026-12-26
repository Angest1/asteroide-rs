//! Low-level safe-Rust protobuf wire primitives and shared OTLP Resource/KeyValue/AnyValue decoders.

use serde_json::{json, Map, Value};

pub(crate) const MAX_DEPTH: usize = 16;
pub(crate) const MAX_ITEMS: usize = 2048;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProtoError {
    Truncated,
    MalformedVarint,
    DepthExceeded,
    UnsupportedWireType(u8),
}

pub(crate) struct Cursor<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> Cursor<'a> {
    pub(crate) fn new(buf: &'a [u8]) -> Self {
        Self { buf, pos: 0 }
    }

    pub(crate) fn is_eof(&self) -> bool {
        self.pos >= self.buf.len()
    }

    pub(crate) fn read_varint(&mut self) -> Result<u64, ProtoError> {
        let mut out = 0u64;
        let mut shift = 0u32;
        while shift < 64 {
            if self.pos >= self.buf.len() {
                return Err(ProtoError::Truncated);
            }
            let b = self.buf[self.pos];
            self.pos += 1;
            out |= ((b & 0x7f) as u64) << shift;
            if b & 0x80 == 0 {
                return Ok(out);
            }
            shift += 7;
        }
        Err(ProtoError::MalformedVarint)
    }

    pub(crate) fn read_bytes(&mut self) -> Result<&'a [u8], ProtoError> {
        let len = self.read_varint()? as usize;
        if self.pos.saturating_add(len) > self.buf.len() {
            return Err(ProtoError::Truncated);
        }
        let slice = &self.buf[self.pos..self.pos + len];
        self.pos += len;
        Ok(slice)
    }

    pub(crate) fn read_fixed64(&mut self) -> Result<u64, ProtoError> {
        if self.pos.saturating_add(8) > self.buf.len() {
            return Err(ProtoError::Truncated);
        }
        let bytes: [u8; 8] = self.buf[self.pos..self.pos + 8]
            .try_into()
            .map_err(|_| ProtoError::Truncated)?;
        self.pos += 8;
        Ok(u64::from_le_bytes(bytes))
    }

    pub(crate) fn read_fixed32(&mut self) -> Result<u32, ProtoError> {
        if self.pos.saturating_add(4) > self.buf.len() {
            return Err(ProtoError::Truncated);
        }
        let bytes: [u8; 4] = self.buf[self.pos..self.pos + 4]
            .try_into()
            .map_err(|_| ProtoError::Truncated)?;
        self.pos += 4;
        Ok(u32::from_le_bytes(bytes))
    }

    pub(crate) fn read_tag(&mut self) -> Result<(u32, u8), ProtoError> {
        let tag = self.read_varint()?;
        Ok(((tag >> 3) as u32, (tag & 0x07) as u8))
    }

    pub(crate) fn skip(&mut self, wire_type: u8) -> Result<(), ProtoError> {
        match wire_type {
            0 => {
                let _ = self.read_varint()?;
            }
            1 => {
                let _ = self.read_fixed64()?;
            }
            2 => {
                let _ = self.read_bytes()?;
            }
            5 => {
                let _ = self.read_fixed32()?;
            }
            other => return Err(ProtoError::UnsupportedWireType(other)),
        }
        Ok(())
    }
}

pub(crate) fn decode_resource(bytes: &[u8], depth: usize) -> Result<Value, ProtoError> {
    check_depth(depth)?;
    let mut cur = Cursor::new(bytes);
    let mut attrs = Vec::new();
    while !cur.is_eof() && attrs.len() < 128 {
        let (field, wt) = cur.read_tag()?;
        if field == 1 && wt == 2 {
            attrs.push(decode_key_value(cur.read_bytes()?, depth + 1)?);
        } else {
            cur.skip(wt)?;
        }
    }
    Ok(json!({ "attributes": attrs }))
}

pub(crate) fn decode_key_value(bytes: &[u8], depth: usize) -> Result<Value, ProtoError> {
    check_depth(depth)?;
    let mut cur = Cursor::new(bytes);
    let mut key = String::new();
    let mut value = json!({});
    while !cur.is_eof() {
        let (field, wt) = cur.read_tag()?;
        match (field, wt) {
            (1, 2) => key = String::from_utf8_lossy(cur.read_bytes()?).into_owned(),
            (2, 2) => value = decode_any_value(cur.read_bytes()?, depth + 1)?,
            _ => cur.skip(wt)?,
        }
    }
    Ok(json!({ "key": key, "value": value }))
}

pub(crate) fn decode_any_value(bytes: &[u8], depth: usize) -> Result<Value, ProtoError> {
    check_depth(depth)?;
    let mut cur = Cursor::new(bytes);
    let mut out = Map::new();
    while !cur.is_eof() {
        let (field, wt) = cur.read_tag()?;
        match (field, wt) {
            (1, 2) => {
                out.insert(
                    "stringValue".into(),
                    Value::String(String::from_utf8_lossy(cur.read_bytes()?).into_owned()),
                );
            }
            (2, 0) => {
                out.insert("boolValue".into(), Value::Bool(cur.read_varint()? != 0));
            }
            (3, 0) => {
                out.insert(
                    "intValue".into(),
                    Value::String((cur.read_varint()? as i64).to_string()),
                );
            }
            (4, 1) => {
                out.insert(
                    "doubleValue".into(),
                    json!(f64::from_bits(cur.read_fixed64()?)),
                );
            }
            _ => cur.skip(wt)?,
        }
    }
    Ok(Value::Object(out))
}

pub(crate) fn check_depth(depth: usize) -> Result<(), ProtoError> {
    if depth > MAX_DEPTH {
        Err(ProtoError::DepthExceeded)
    } else {
        Ok(())
    }
}

pub(crate) fn hex_encode(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}
