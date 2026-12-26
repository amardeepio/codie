//! Prints the built-in theme palettes as JSON for desktop code generation.
//!
//! Run through `cargo xtask bindings`, which wraps the output in a TypeScript
//! module so the desktop app can apply the saved theme before the sidecar
//! connects.

fn main() -> anyhow::Result<()> {
    let themes = codie_tui::theme::BUILTIN_THEMES
        .iter()
        .filter(|name| **name != "system")
        .filter_map(|name| {
            let theme = codie_tui::theme::Theme::load(Some(name)).ok()?;
            Some(serde_json::json!({
                "name": theme.name,
                "colors": theme.palette.to_hex(),
            }))
        })
        .collect::<Vec<_>>();
    println!("{}", serde_json::to_string(&themes)?);
    Ok(())
}
