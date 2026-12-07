import type ViewSettingsDialog from "sap/m/ViewSettingsDialog";
import ViewSettingsFilterItem, { $ViewSettingsFilterItemSettings } from "sap/m/ViewSettingsFilterItem";
import ViewSettingsItem from "sap/m/ViewSettingsItem";

/** Builds one category from the caller's domain-specific labels/keys and inserts it at the requested position. */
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
