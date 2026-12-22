import type ViewSettingsDialog from "sap/m/ViewSettingsDialog";
import ViewSettingsFilterItem, { $ViewSettingsFilterItemSettings } from "sap/m/ViewSettingsFilterItem";
import ViewSettingsItem from "sap/m/ViewSettingsItem";

/**
 * Builds one category from the caller's domain-specific labels/keys and inserts it at the requested position.
 *
 * @param dialog - Settings dialog receiving the category.
 * @param settings - Category settings, including its key, label, and multiple-selection behavior.
 * @param choices - Choice keys and optional display labels, kept in the supplied order.
 * @param index - Zero-based insertion position in the dialog's filter categories.
 */
export function insertFilterCategory(
  dialog: ViewSettingsDialog,
  settings: $ViewSettingsFilterItemSettings,
  choices: { key: string; text?: string }[],
  index: number
): void {
  const category = new ViewSettingsFilterItem(settings);
  choices.forEach((choice) => category.addItem(new ViewSettingsItem(choice)));
  dialog.insertFilterItem(category, index);
}
