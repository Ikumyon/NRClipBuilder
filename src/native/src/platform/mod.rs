//! Shared platform interface and application storage policy.
use anyhow::{Context, Result};
use std::{
    fs::{self, OpenOptions},
    io::{ErrorKind, Write},
    path::{Path, PathBuf},
};

#[cfg(target_os = "linux")]
#[path = "linux.rs"]
mod os;
#[cfg(target_os = "windows")]
#[path = "windows.rs"]
mod os;

#[cfg(any(target_os = "linux", test))]
mod linux_input;
pub(crate) mod startup;
pub use os::{bundle_library, initialize, startup_ready, supervise_startup};

fn application_root(package_file: &Path, executable: &Path, packaged: bool) -> Result<PathBuf> {
    if packaged {
        return executable
            .parent()
            .map(Path::to_path_buf)
            .context("Cannot determine the application root");
    }
    package_file
        .ancestors()
        .find(|path| path.join("pyproject.toml").is_file())
        .map(Path::to_path_buf)
        .context("Cannot determine the source checkout root")
}

fn create_data_directory(root: &Path) -> Result<PathBuf> {
    let directory = root.join(".userdata");
    std::fs::create_dir_all(&directory)
        .with_context(|| format!("Cannot create {}", directory.display()))?;
    os::prepare_data_directory(&directory)?;
    Ok(directory)
}

pub fn data_directory(package_file: &Path, packaged: bool) -> Result<String> {
    let root = application_root(package_file, &std::env::current_exe()?, packaged)?;
    Ok(create_data_directory(&root)?.to_string_lossy().into_owned())
}

pub fn atomic_write(path: &str, data: &[u8], retain_existing: bool) -> Result<()> {
    let target = Path::new(path);
    let parent = target
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    std::fs::create_dir_all(parent)?;
    let mut temporary = tempfile::NamedTempFile::new_in(parent)?;
    temporary.write_all(data)?;
    temporary.as_file().sync_all()?;
    if !retain_existing {
        return os::replace_file(temporary, target, parent);
    }

    let metadata = match fs::symlink_metadata(target) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == ErrorKind::NotFound => {
            temporary
                .persist_noclobber(target)
                .map_err(|error| error.error)?;
            return Ok(());
        }
        Err(error) => return Err(error.into()),
    };
    anyhow::ensure!(
        metadata.is_file(),
        "Cannot retain a non-regular file: {}",
        target.display()
    );
    let stem = target.file_stem().context("Missing output file name")?;
    let backup = (1..)
        .find_map(|number| {
            let mut name = stem.to_os_string();
            name.push(if number == 1 {
                ".bak".to_owned()
            } else {
                format!(".bak-{number}")
            });
            if let Some(extension) = target.extension() {
                name.push(".");
                name.push(extension);
            }
            let candidate = parent.join(name);
            match OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&candidate)
            {
                Ok(_) => Some(Ok(candidate)),
                Err(error) if error.kind() == ErrorKind::AlreadyExists => None,
                Err(error) => Some(Err(error)),
            }
        })
        .transpose()?
        .context("Cannot reserve a backup file name")?;

    if let Err(error) = fs::rename(target, &backup) {
        let _ = fs::remove_file(&backup);
        return Err(error).context("Cannot rename the existing output");
    }
    if let Err(error) = temporary.persist_noclobber(target) {
        if fs::hard_link(&backup, target).is_ok() {
            let _ = fs::remove_file(&backup);
            return Err(error.error)
                .context("Cannot save the new output; the original was restored");
        }
        return Err(error.error).with_context(|| {
            format!(
                "Cannot save the new output; the original is at {}",
                backup.display()
            )
        });
    }
    Ok(())
}

pub fn open_external(target: &str) -> Result<()> {
    open::that_detached(target).context("Cannot open external browser")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retains_existing_exports_under_unused_names() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let target = directory.path().join("unchi.nrclip");
        let target_path = target.to_str().context("Expected a UTF-8 test path")?;

        atomic_write(target_path, b"original", true)?;
        assert!(!directory.path().join("unchi.bak.nrclip").exists());
        atomic_write(target_path, b"second", true)?;
        atomic_write(target_path, b"third", true)?;

        assert_eq!(fs::read(target)?, b"third");
        assert_eq!(
            fs::read(directory.path().join("unchi.bak.nrclip"))?,
            b"original"
        );
        assert_eq!(
            fs::read(directory.path().join("unchi.bak-2.nrclip"))?,
            b"second"
        );
        Ok(())
    }
}
