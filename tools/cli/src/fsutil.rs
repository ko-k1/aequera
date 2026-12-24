//! File-system helpers shared by the CLI modules.

use std::path::{Path, PathBuf};

/// Write `bytes` to `path` through `<path>.tmp-<pid>` and a rename in the
/// same directory: a crash never leaves a half-written file behind.
pub(crate) fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let mut tmp = path.as_os_str().to_owned();
    tmp.push(format!(".tmp-{}", std::process::id()));
    let tmp = PathBuf::from(tmp);
    std::fs::write(&tmp, bytes).map_err(|e| format!("{}: {e}", tmp.display()))?;
    std::fs::rename(&tmp, path).map_err(|e| format!("{}: {e}", path.display()))
}

/// Create a uniquely named entry in the system temp directory with `create`,
/// which must fail with `AlreadyExists` on an existing path (`create_new`,
/// `create_dir`): a predictable name that is opened anyway would let someone
/// plant a symlink there first. The attempt counter keeps parallel processes
/// from colliding.
pub(crate) fn create_unique_temp(
    prefix: &str,
    create: impl Fn(&Path) -> std::io::Result<()>,
) -> Result<PathBuf, String> {
    for attempt in 0..100 {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or_default();
        let path = std::env::temp_dir().join(format!(
            "aequera-{prefix}-{}-{nanos}-{attempt}",
            std::process::id()
        ));
        match create(&path) {
            Ok(()) => return Ok(path),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("could not create {}: {e}", path.display())),
        }
    }
    Err(format!(
        "could not create a unique {prefix} path after 100 attempts"
    ))
}

/// Whether `path` itself is a symlink (never followed; false when missing).
pub(crate) fn is_symlink(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|m| m.file_type().is_symlink())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testutil;

    #[test]
    fn create_unique_temp_never_reuses_an_existing_path() {
        let create = |p: &Path| std::fs::create_dir(p);
        let a = create_unique_temp("fsutil-test", create).unwrap();
        let b = create_unique_temp("fsutil-test", create).unwrap();
        assert_ne!(a, b);
        assert!(a.is_dir() && b.is_dir());
        // Every name taken: gives up instead of opening someone else's path.
        let taken = |_: &Path| Err(std::io::ErrorKind::AlreadyExists.into());
        let err = create_unique_temp("fsutil-test", taken).unwrap_err();
        assert!(err.contains("after 100 attempts"), "got: {err}");
        std::fs::remove_dir_all(&a).ok();
        std::fs::remove_dir_all(&b).ok();
    }

    #[test]
    fn write_atomic_replaces_content_and_leaves_no_temp_file() {
        let dir = testutil::scratch("fsutil", "atomic");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("state.json");
        write_atomic(&path, b"one").unwrap();
        write_atomic(&path, b"two").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"two");
        let names: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        assert_eq!(names, ["state.json"]);
        std::fs::remove_dir_all(&dir).ok();
    }
}
