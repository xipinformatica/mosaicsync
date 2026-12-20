/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */
import * as branding from "../core/custom-branding.js";

// Created on first open. No upload, conversion or persistence in the input loop.
export function createBrandingEditor({ dialog, saveButton, optimizeImageFile, t, showToast,
  closeDialog, paintBrandIdentity, restore }) {
  const field = name => document.getElementById("customBranding" + name);
  const enabled = field("Enabled"), text = field("TextInput"), file = field("LogoFile");
  const image = field("LogoImage"), empty = field("LogoEmpty"), remove = field("RemoveLogo");
  const row = document.createElement("div"), label = document.createElement("label");
  const range = document.createElement("input"), output = document.createElement("output");
  const reset = document.createElement("button");
  row.className = "brand-scale";
  range.id = "customBrandingLogoScale";
  range.type = "range";
  range.min = "50";
  range.max = "150";
  range.step = "1";
  label.htmlFor = range.id;
  output.setAttribute("for", range.id);
  reset.className = "text-button";
  reset.type = "button";
  row.append(label, range, output, reset);
  field("LogoPreview").parentElement.after(row);

  let baseline, logo, frame = 0, generation = 0, saving = false;
  const values = () => ({ logo, text: text.value, enabled: enabled.checked, logoScale: Number(range.value) });
  function paint() {
    frame = 0;
    if (!baseline || !dialog.open) return;
    output.textContent = range.value + "%";
    range.setAttribute("aria-valuetext", output.textContent);
    image.style.transform = "scale(" + Number(range.value) / 100 + ")";
    paintBrandIdentity(values(), true);
  }
  function preview() {
    if (!frame) frame = requestAnimationFrame(paint);
  }
  function setLogo(value, scale) {
    logo = value;
    if (value) image.src = value;
    else image.removeAttribute("src");
    row.hidden = image.hidden = remove.disabled = !value;
    empty.hidden = !!value;
    range.value = String(scale || 100);
    preview();
  }
  range.addEventListener("input", preview);
  enabled.addEventListener("change", preview);
  text.addEventListener("input", preview);
  reset.addEventListener("click", () => { range.value = "100"; preview(); });
  remove.addEventListener("click", () => {
    if (saving) return;
    ++generation;
    saveButton.disabled = false;
    setLogo("", 100);
  });
  field("Reset").addEventListener("click", () => {
    if (saving) return;
    ++generation;
    saveButton.disabled = false;
    enabled.checked = false;
    text.value = "";
    setLogo("", 100);
  });
  file.addEventListener("change", async () => {
    const input = file.files?.[0];
    file.value = "";
    if (!input || !dialog.open || saving) return;
    const token = ++generation;
    saveButton.disabled = true;
    try {
      if (!branding.CUSTOM_BRANDING_ALLOWED_MIME_TYPES.includes(String(input.type || "").toLowerCase())) throw Error();
      const optimized = await optimizeImageFile(input, {
        maxWidth: branding.CUSTOM_BRANDING_LOGO_MAX_WIDTH, maxHeight: branding.CUSTOM_BRANDING_LOGO_MAX_HEIGHT,
        minWidth: 120, minHeight: 48, targetBytes: branding.CUSTOM_BRANDING_LOGO_TARGET_BYTES,
        initialQuality: 0.94, maxInputBytes: branding.CUSTOM_BRANDING_LOGO_INPUT_MAX_BYTES
      });
      if (token === generation && dialog.open) {
        setLogo(branding.normalizeCustomBrandingLogo(optimized, { strict: true }), Number(range.value));
      }
    } catch {
      if (token === generation && dialog.open) showToast(t("brandingLogoInvalid"));
    } finally {
      if (token === generation) saveButton.disabled = false;
    }
  });
  dialog.addEventListener("close", () => {
    if (dialog.open) return;
    ++generation;
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    baseline = null;
    logo = file.value = "";
    image.removeAttribute("src");
    restore();
  });
  return {
    open(saved) {
      ++generation;
      baseline = saved;
      saving = saveButton.disabled = false;
      label.textContent = t("brandingLogoSize");
      reset.textContent = t("reset");
      enabled.checked = saved.enabled;
      text.value = saved.text;
      setLogo(saved.logo, saved.logoScale);
    },
    async save() {
      if (!baseline || !dialog.open || saveButton.disabled) return;
      const token = ++generation;
      saveButton.disabled = saving = true;
      try {
        const saved = await branding.writeCustomBranding(values(), { baseline });
        if (generation !== token || !dialog.open) return;
        paintBrandIdentity(saved);
        closeDialog(dialog);
        showToast(t("brandingSaved"));
      } catch {
        if (token === generation && dialog.open) showToast(t("brandingSaveFailed"));
      } finally {
        if (token === generation) saveButton.disabled = saving = false;
      }
    }
  };
}
