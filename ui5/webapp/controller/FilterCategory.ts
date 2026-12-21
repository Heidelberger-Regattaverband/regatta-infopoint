import type ViewSettingsDialog from "sap/m/ViewSettingsDialog";
import ViewSettingsFilterItem, { $ViewSettingsFilterItemSettings } from "sap/m/ViewSettingsFilterItem";
import ViewSettingsItem from "sap/m/ViewSettingsItem";
import type { Filters } from "../model/generated/rest/Filters";

type CommonCategory = "boatClass" | "ageClass" | "distance" | "lightweight";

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

/**
 * Inserts common race-related categories only when they provide multiple choices.
 * Callers specify their binding prefix and category order so view-specific filters remain unchanged.
 *
 * @param dialog - Settings dialog receiving the categories.
 * @param filters - Backend choices for boat class, age class, distance, and lightweight status.
 * @param prefix - Binding-path prefix, such as race/ for heat-table filters.
 * @param indices - Requested categories and their insertion indices, traversed in property order.
 * @param i18n - Translator used for the lightweight yes/no choice labels.
 * @returns No value; matching multi-choice categories are inserted into the dialog.
 */
export function insertRaceFilterCategories(
  dialog: ViewSettingsDialog,
  filters: Filters,
  prefix: string,
  indices: Partial<Record<CommonCategory, number>>,
  i18n: (key: string) => string
): void {
  const choices = {
    boatClass: filters.boatClasses?.map((item) => ({
      text: `${item.caption} (${item.abbreviation})`,
      key: `${prefix}boatClass/id___EQ___${item.id}`
    })),
    ageClass: filters.ageClasses?.map((item) => ({
      text: `${item.caption} ${item.suffix}`,
      key: `${prefix}ageClass/id___EQ___${item.id}`
    })),
    distance: filters.distances?.map((value) => ({ text: `${value}m`, key: `${prefix}distance___EQ___${value}` })),
    lightweight: filters.lightweight?.map((value) => ({
      text: i18n(value ? "common.yes" : "common.no"),
      key: `${prefix}lightweight___EQ___${value}`
    }))
  };
  for (const key of Object.keys(indices) as CommonCategory[]) {
    const items = choices[key];
    const index = indices[key];
    if (items && items.length > 1 && index !== undefined) {
      insertFilterCategory(
        dialog,
        {
          key,
          multiSelect: key !== "lightweight",
          text: `{i18n>common.${key}}`
        },
        items,
        index
      );
    }
  }
}
