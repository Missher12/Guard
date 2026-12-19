use std::{borrow::Cow, ptr, slice};

use memchr::memmem;

const MAX_BYTES: usize = 64 * 1024 * 1024;

#[repr(C)]
pub struct Edit {
    old: *const u8,
    old_len: usize,
    new: *const u8,
    new_len: usize,
    count: usize,
}

#[repr(C)]
pub struct Output {
    data: *mut u8,
    len: usize,
}

#[repr(i32)]
enum Failure {
    CountMismatch = 1,
    UsePython = 2,
    TooLarge = 3,
}

fn apply_rule(
    text: &[u8],
    old: &[u8],
    new: &[u8],
    count: usize,
    last: bool,
    validate: bool,
) -> Result<Option<Vec<u8>>, Failure> {
    let removed = old
        .len()
        .checked_mul(count)
        .filter(|&len| len <= text.len())
        .ok_or(Failure::CountMismatch)?;
    let size = new
        .len()
        .checked_mul(count)
        .and_then(|added| added.checked_add(text.len() - removed));
    let matches = memmem::find_iter(text, old);
    let materialize = old != new && !(last && validate);
    if let Some(size) = size.filter(|&len| materialize && len <= MAX_BYTES) {
        let mut output = Vec::with_capacity(size);
        let mut start = 0;
        let mut found = 0;
        for offset in matches {
            if found == count {
                return Err(Failure::CountMismatch);
            }
            output.extend_from_slice(&text[start..offset]);
            output.extend_from_slice(new);
            start = offset + old.len();
            found += 1;
        }
        if found != count {
            return Err(Failure::CountMismatch);
        }
        output.extend_from_slice(&text[start..]);
        return Ok(Some(output));
    }

    if matches.take(count + 1).count() != count {
        return Err(Failure::CountMismatch);
    }
    if size.is_none_or(|len| len > MAX_BYTES) {
        // The Python worker permits an expanded intermediate result if a later
        // rule brings it back within the file size limit.
        return Err(if last {
            Failure::TooLarge
        } else {
            Failure::UsePython
        });
    }
    Ok(None)
}

/// The worker passes borrowed byte slices for the input and each encoded rule.
/// It keeps all input buffers alive for the call. When data is returned, the
/// caller releases it exactly once through guard_text_free_v1.
///
/// # Safety
/// Input and edit pointers must describe initialized slices. The worker validates
/// rule types, nonempty needles and positive counts before crossing this boundary.
/// The caller must provide an initialized, writable output slot without aliasing
/// any input and zero it before the call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn guard_text_replace_v1(
    input: *const u8,
    len: usize,
    edits: *const Edit,
    edit_count: usize,
    validate: u8,
    output: *mut Output,
) -> i32 {
    let input = unsafe { slice::from_raw_parts(input, len) };
    if len > MAX_BYTES || simdutf8::basic::from_utf8(input).is_err() {
        return Failure::UsePython as i32;
    }
    let edits = unsafe { slice::from_raw_parts(edits, edit_count) };
    let mut text = Cow::Borrowed(input);
    for (index, edit) in edits.iter().enumerate() {
        let old = unsafe { slice::from_raw_parts(edit.old, edit.old_len) };
        let new = unsafe { slice::from_raw_parts(edit.new, edit.new_len) };
        // For a single dense ASCII substitution, count in bulk and map bytes.
        // Sparse matches and rule chains keep the original span-copy algorithm.
        if let (1, [from], [to]) = (edits.len(), old, new)
            && edit.count >= input.len().div_ceil(16)
        {
            if memchr::memchr_iter(*from, input).count() != edit.count {
                return Failure::CountMismatch as i32;
            }
            if validate == 0 && from != to {
                text = Cow::Owned(
                    input
                        .iter()
                        .map(|&b| if b == *from { *to } else { b })
                        .collect(),
                );
            }
            break;
        }
        match apply_rule(
            &text,
            old,
            new,
            edit.count,
            index + 1 == edits.len(),
            validate != 0,
        ) {
            Ok(Some(bytes)) => text = Cow::Owned(bytes),
            Ok(None) => {}
            Err(error) => return error as i32,
        }
    }
    if let (0, Cow::Owned(bytes)) = (validate, text)
        && bytes.as_slice() != input
    {
        let len = bytes.len();
        let data = Box::into_raw(bytes.into_boxed_slice()).cast::<u8>();
        unsafe { output.write(Output { data, len }) };
    }
    0
}

/// # Safety
/// The pointer and length must be a pair returned by guard_text_replace_v1.
/// This function must be called at most once for that pair.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn guard_text_free_v1(data: *mut u8, len: usize) {
    let bytes = ptr::slice_from_raw_parts_mut(data, len);
    unsafe { drop(Box::from_raw(bytes)) };
}
