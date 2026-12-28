//! Stream the entire input through the platform system digest on Intel Macs.
//! No file identity cache, partial verification, or trust in timestamps.
#[cfg(not(all(target_os = "macos", target_arch = "x86_64")))]
mod platform {
    use sha2::{Digest, Sha256};
    use std::io;
    pub fn start() -> io::Result<Sha256> {
        Ok(Sha256::default())
    }
    pub fn finish(sum: Sha256) -> io::Result<String> {
        Ok(format!("{:x}", sum.finalize()))
    }
}

pub(super) use platform::{finish, start};

#[cfg(all(target_os = "macos", target_arch = "x86_64"))]
mod platform {
    use std::io::{self, Write};

    // <CommonCrypto/CommonDigest.h>, CC_LONG is uint32_t on this ABI.
    #[derive(Default)]
    #[repr(C)]
    struct Context {
        count: [u32; 2],
        hash: [u32; 8],
        wbuf: [u32; 16],
    }
    unsafe extern "C" {
        fn CC_SHA256_Init(ctx: *mut Context) -> i32;
        fn CC_SHA256_Update(ctx: *mut Context, data: *const u8, len: u32) -> i32;
        fn CC_SHA256_Final(out: *mut u8, ctx: *mut Context) -> i32;
    }
    fn checked(status: i32) -> io::Result<()> {
        if status == 1 {
            Ok(())
        } else {
            Err(io::Error::other("system digest failed"))
        }
    }
    pub struct Checksum(Context);
    pub fn start() -> io::Result<Checksum> {
        let mut ctx = Context::default();
        // SAFETY: live, writable C context with the SDK's layout.
        checked(unsafe { CC_SHA256_Init(&mut ctx) })?;
        Ok(Checksum(ctx))
    }
    impl Write for Checksum {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            let n = buf.len().min(u32::MAX as usize);
            // SAFETY: only the first n initialized bytes, no retained pointers.
            checked(unsafe { CC_SHA256_Update(&mut self.0, buf.as_ptr(), n as u32) })?;
            Ok(n)
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }
    pub fn finish(mut sum: Checksum) -> io::Result<String> {
        use std::fmt::Write;
        let mut bytes = [0_u8; 32];
        // SAFETY: initialized context consumed once, output is CC_SHA256_DIGEST_LENGTH bytes.
        checked(unsafe { CC_SHA256_Final(bytes.as_mut_ptr(), &mut sum.0) })?;
        let mut result = String::with_capacity(64);
        for b in bytes {
            write!(result, "{b:02x}").unwrap();
        }
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};
    use std::io::Write;

    #[test]
    fn asset_verification_is_independent_of_input_chunking() -> std::io::Result<()> {
        let data: Vec<_> = (0..=u8::MAX).cycle().take(524_309).collect();
        for len in [
            0,
            1,
            55,
            56,
            63,
            64,
            65,
            4095,
            4096,
            8193,
            524288,
            data.len(),
        ] {
            let bytes = &data[..len];
            let expected = format!("{:x}", Sha256::digest(bytes));
            for width in [1, 7, 64, 511, 8192, 524288] {
                let mut h = start()?;
                for part in bytes.chunks(width) {
                    h.write_all(part)?;
                }
                assert_eq!(finish(h)?, expected);
            }
        }
        Ok(())
    }
}
