//! What the app knows about the device it runs on, beyond the platform.
//!
//! An Onyx Boox is an Android tablet with an e-ink screen: there, following
//! the system means the e-ink theme. Android names the maker in its build
//! properties (`ro.product.manufacturer`, and the brand beside it), which
//! `getprop` reads without any permission.

// Spec: APP-19
/// Makers whose every device has an e-ink screen.
const EINK_MAKERS: &[&str] = &["onyx"];

// Spec: APP-19
/// Whether a device made or branded `name` has an e-ink screen.
pub fn eink_maker(name: &str) -> bool {
    let name = name.trim().to_lowercase();
    EINK_MAKERS.iter().any(|m| name == *m || name.starts_with(&format!("{m} ")))
}

#[cfg(target_os = "android")]
fn property(name: &str) -> Option<String> {
    let out = std::process::Command::new("getprop").arg(name).output().ok()?;
    out.status
        .success()
        .then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
}

// Spec: APP-19
/// Whether this device has an e-ink screen, as far as the app can tell.
pub fn eink() -> bool {
    #[cfg(target_os = "android")]
    {
        ["ro.product.manufacturer", "ro.product.brand"]
            .iter()
            .filter_map(|p| property(p))
            .any(|v| eink_maker(&v))
    }
    #[cfg(not(target_os = "android"))]
    {
        false
    }
}

#[cfg(test)]
mod tests {
    use super::eink_maker;

    #[test]
    fn onyx_is_eink_whatever_its_case() {
        assert!(eink_maker("ONYX"));
        assert!(eink_maker("Onyx"));
        assert!(eink_maker(" onyx\n"));
        assert!(eink_maker("Onyx International"));
    }

    #[test]
    fn other_makers_are_not() {
        assert!(!eink_maker("samsung"));
        assert!(!eink_maker("Google"));
        assert!(!eink_maker("onyxia"));
        assert!(!eink_maker(""));
    }
}
