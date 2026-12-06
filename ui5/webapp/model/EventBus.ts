/** Application event-bus channels, kept separate from model names. */
export const EventBusChannels = {
  /** Race list-navigation commands and selected-race change notifications. */
  Race: "race",
  /** Heat list-navigation commands and selected-heat change notifications. */
  Heat: "heat"
} as const;

/** Union of supported application event-bus channels, derived from their constants. */
export type EventBusChannel = (typeof EventBusChannels)[keyof typeof EventBusChannels];

/** Event IDs shared by the race and heat channels. */
export const EventBusEvents = {
  /** Requests selection of the first list item. */
  First: "first",
  /** Requests selection of the previous list item. */
  Previous: "previous",
  /** Requests selection of the next list item. */
  Next: "next",
  /** Requests selection of the last list item. */
  Last: "last",
  /** Announces that the component's shared selection model has changed. */
  ItemChanged: "itemChanged"
} as const;

/** Union of supported application event IDs, derived from their constants. */
export type EventBusEventId = (typeof EventBusEvents)[keyof typeof EventBusEvents];
