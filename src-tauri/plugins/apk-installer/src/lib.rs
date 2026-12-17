//! Hands a verified update APK to Android's system package installer (APP-16).
//! Elsewhere this isn't used.

use serde::{Deserialize, Serialize};
use tauri::{
    plugin::{Builder, TauriPlugin},
    Manager, Runtime,
};

mod error;
pub use error::{Error, Result};

/// What Android's package installer did.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InstallResult {
    /// `"launched"` when the installer sheet opened, or `"needs_permission"`
    /// when Android Settings opened to grant install-unknown-apps permission.
    pub status: String,
}

#[derive(Serialize)]
struct InstallArgs<'a> {
    path: &'a str,
}

#[cfg(target_os = "android")]
mod android {
    use super::*;
    use serde::de::DeserializeOwned;
    use tauri::plugin::{PluginApi, PluginHandle};
    use tauri::AppHandle;

    pub fn init<R: Runtime, C: DeserializeOwned>(_app: &AppHandle<R>, api: PluginApi<R, C>) -> Result<ApkInstaller<R>> {
        Ok(ApkInstaller(api.register_android_plugin("com.madsbuch.commonplace.apkinstaller", "ApkInstallerPlugin")?))
    }

    pub struct ApkInstaller<R: Runtime>(PluginHandle<R>);

    impl<R: Runtime> ApkInstaller<R> {
        pub fn install(&self, path: &str) -> Result<InstallResult> {
            Ok(self.0.run_mobile_plugin::<InstallResult>("install", InstallArgs { path })?)
        }
    }
}

#[cfg(not(target_os = "android"))]
mod other {
    use super::*;
    use serde::de::DeserializeOwned;
    use tauri::plugin::PluginApi;
    use tauri::AppHandle;

    pub fn init<R: Runtime, C: DeserializeOwned>(_app: &AppHandle<R>, _api: PluginApi<R, C>) -> Result<ApkInstaller<R>> {
        Ok(ApkInstaller(std::marker::PhantomData))
    }

    pub struct ApkInstaller<R: Runtime>(std::marker::PhantomData<fn() -> R>);

    impl<R: Runtime> ApkInstaller<R> {
        pub fn install(&self, path: &str) -> Result<InstallResult> {
            let _ = InstallArgs { path };
            Err(Error::Other("APK installation is Android-only".into()))
        }
    }
}

#[cfg(target_os = "android")]
pub use android::ApkInstaller;
#[cfg(not(target_os = "android"))]
pub use other::ApkInstaller;

pub trait ApkInstallerExt<R: Runtime> {
    fn apk_installer(&self) -> &ApkInstaller<R>;
}

impl<R: Runtime, T: Manager<R>> ApkInstallerExt<R> for T {
    fn apk_installer(&self) -> &ApkInstaller<R> {
        self.state::<ApkInstaller<R>>().inner()
    }
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("apk-installer")
        .setup(|app, api| {
            #[cfg(target_os = "android")]
            let s = android::init(app, api)?;
            #[cfg(not(target_os = "android"))]
            let s = other::init(app, api)?;
            app.manage(s);
            Ok(())
        })
        .build()
}
