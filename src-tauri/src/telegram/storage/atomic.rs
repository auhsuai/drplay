//! Atomic file replacement and Windows owner-only ACL hardening shared by the
//! Telegram storage modules.

use std::fs::{self, File};
use std::io::{self, Write};
use std::path::Path;
use uuid::Uuid;

pub(crate) fn atomic_write(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "invalid target path"))?;
    fs::create_dir_all(parent)?;
    harden_path(parent, true);

    let tmp_path = parent.join(format!(
        ".tmp_{}_{}",
        std::process::id(),
        Uuid::new_v4()
    ));
    let written = (|| -> io::Result<()> {
        let mut file = File::create(&tmp_path)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        replace_file(&tmp_path, path)
    })();
    if written.is_err() {
        let _ = fs::remove_file(&tmp_path);
    }
    written?;
    harden_path(path, false);
    Ok(())
}

fn replace_file(tmp: &Path, target: &Path) -> io::Result<()> {
    #[cfg(windows)]
    if target.exists() {
        // Windows rename does not replace an existing destination.
        let _ = fs::remove_file(target);
    }
    fs::rename(tmp, target)
}

fn harden_path(path: &Path, is_dir: bool) {
    #[cfg(windows)]
    {
        if let Err(reason) = windows_acl::apply_owner_only(path, is_dir) {
            log::warn!("[telegram] owner-only ACL not applied: {reason}");
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (path, is_dir);
    }
}

#[cfg(windows)]
mod windows_acl {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;
    use std::ptr;

    use windows_sys::Win32::Foundation::{CloseHandle, LocalFree, HANDLE};
    use windows_sys::Win32::Security::Authorization::{
        ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
        SetNamedSecurityInfoW, SDDL_REVISION_1, SE_FILE_OBJECT,
    };
    use windows_sys::Win32::Security::{
        GetSecurityDescriptorDacl, GetTokenInformation, TokenUser, ACL, DACL_SECURITY_INFORMATION,
        PROTECTED_DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, TOKEN_QUERY, TOKEN_USER,
    };
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    fn to_wide(value: &str) -> Vec<u16> {
        value.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn read_wide(ptr: *const u16) -> String {
        let mut len = 0usize;
        // SAFETY: ptr is a NUL-terminated string returned by Win32.
        unsafe {
            while *ptr.add(len) != 0 {
                len += 1;
            }
            String::from_utf16_lossy(std::slice::from_raw_parts(ptr, len))
        }
    }

    fn current_user_sid() -> Result<String, String> {
        let mut token: HANDLE = ptr::null_mut();
        // SAFETY: valid out-pointer and pseudo process handle.
        let ok = unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) };
        if ok == 0 || token.is_null() {
            return Err("OpenProcessToken failed".to_string());
        }

        let mut needed: u32 = 0;
        // SAFETY: first call queries required buffer length only.
        unsafe {
            GetTokenInformation(token, TokenUser, ptr::null_mut(), 0, &mut needed);
        }
        if needed == 0 {
            // SAFETY: token was opened above.
            unsafe { CloseHandle(token) };
            return Err("GetTokenInformation length query failed".to_string());
        }

        let words = (needed as usize + std::mem::size_of::<usize>() - 1)
            / std::mem::size_of::<usize>();
        let mut buffer = vec![0usize; words.max(1)];
        let mut returned: u32 = 0;
        // SAFETY: buffer is aligned and at least `needed` bytes.
        let ok = unsafe {
            GetTokenInformation(
                token,
                TokenUser,
                buffer.as_mut_ptr().cast::<c_void>(),
                needed,
                &mut returned,
            )
        };
        // SAFETY: token was opened above.
        unsafe { CloseHandle(token) };
        if ok == 0 {
            return Err("GetTokenInformation(TokenUser) failed".to_string());
        }

        // SAFETY: buffer holds a TOKEN_USER whose SID lives inside the buffer.
        let sid = unsafe { (*(buffer.as_ptr() as *const TOKEN_USER)).User.Sid };
        if sid.is_null() {
            return Err("token user SID is null".to_string());
        }
        let mut sid_string: *mut u16 = ptr::null_mut();
        // SAFETY: sid is valid; sid_string receives a LocalAlloc'd UTF-16 string.
        let ok = unsafe { ConvertSidToStringSidW(sid, &mut sid_string) };
        if ok == 0 || sid_string.is_null() {
            return Err("ConvertSidToStringSidW failed".to_string());
        }
        let text = read_wide(sid_string);
        // SAFETY: sid_string came from ConvertSidToStringSidW (LocalAlloc).
        unsafe { LocalFree(sid_string.cast::<c_void>()) };
        Ok(text)
    }

    /// Replace the path's DACL with a protected single ACE granting full access
    /// to the current user only. Best effort: callers log and continue on error.
    pub fn apply_owner_only(path: &Path, is_dir: bool) -> Result<(), String> {
        let sid = current_user_sid()?;
        let sddl = if is_dir {
            format!("D:P(A;OICI;FA;;;{sid})")
        } else {
            format!("D:P(A;;FA;;;{sid})")
        };
        let sddl_wide = to_wide(&sddl);

        let mut descriptor: PSECURITY_DESCRIPTOR = ptr::null_mut();
        // SAFETY: sddl_wide is NUL-terminated; descriptor is freed below.
        let ok = unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl_wide.as_ptr(),
                SDDL_REVISION_1,
                &mut descriptor,
                ptr::null_mut(),
            )
        };
        if ok == 0 || descriptor.is_null() {
            return Err("ConvertStringSecurityDescriptorToSecurityDescriptorW failed".to_string());
        }

        let mut present = 0i32;
        let mut dacl: *mut ACL = ptr::null_mut();
        let mut defaulted = 0i32;
        // SAFETY: descriptor is valid; out-pointers receive the DACL.
        let ok = unsafe {
            GetSecurityDescriptorDacl(descriptor, &mut present, &mut dacl, &mut defaulted)
        };
        if ok == 0 || present == 0 || dacl.is_null() {
            // SAFETY: descriptor was allocated above.
            unsafe { LocalFree(descriptor.cast::<c_void>()) };
            return Err("GetSecurityDescriptorDacl failed".to_string());
        }

        let path_wide: Vec<u16> = path
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        // SAFETY: path_wide and dacl are valid for the call.
        let status = unsafe {
            SetNamedSecurityInfoW(
                path_wide.as_ptr(),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                ptr::null_mut(),
                ptr::null_mut(),
                dacl,
                ptr::null_mut(),
            )
        };
        // SAFETY: descriptor was allocated above.
        unsafe { LocalFree(descriptor.cast::<c_void>()) };
        if status != 0 {
            return Err(format!("SetNamedSecurityInfoW failed (code {status})"));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::super::temp_dir;
    use super::*;

    #[test]
    fn atomic_write_replaces_existing_file() {
        let dir = temp_dir("atomic");
        let target = dir.join("data.json");
        atomic_write(&target, b"first").unwrap();
        atomic_write(&target, b"second").unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"second");
        let leftovers: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(|entry| entry.ok())
            .filter(|entry| entry.file_name().to_string_lossy().starts_with(".tmp_"))
            .collect();
        assert!(leftovers.is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn owner_only_acl_can_be_applied_to_new_files() {
        let dir = temp_dir("acl");
        let file = dir.join("secret.txt");
        atomic_write(&file, b"secret").unwrap();
        assert!(windows_acl::apply_owner_only(&file, false).is_ok());
        assert!(windows_acl::apply_owner_only(&dir, true).is_ok());
        assert_eq!(fs::read(&file).unwrap(), b"secret");
        let _ = fs::remove_dir_all(&dir);
    }
}
