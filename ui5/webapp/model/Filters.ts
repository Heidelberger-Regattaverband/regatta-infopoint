import Filter from "sap/ui/model/Filter";
import FilterOperator from "sap/ui/model/FilterOperator";

/**
 * Builds a compound OR search without modifying the caller's other filters.
 *
 * @param query - Search text; callers are responsible for trimming or omitting blank input.
 * @param paths - Binding property paths matched with the Contains operator, in their supplied order.
 * @returns An array containing one OR filter over all supplied text properties.
 */
export function createTextSearchFilters(query: string, paths: string[]): Filter[] {
  return [new Filter({ filters: paths.map((path) => new Filter(path, FilterOperator.Contains, query)), and: false })];
}
