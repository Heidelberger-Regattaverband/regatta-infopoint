import type DynamicPage from "sap/f/DynamicPage";
import VBox from "sap/m/VBox";
import type ScrollEnablement from "sap/ui/core/delegate/ScrollEnablement";

/**
 * Groups dynamic-page content while exposing its parent's scroll delegate to PullToRefresh.
 * PullToRefresh requires its immediate parent to provide the delegate; no additional scroller is created.
 *
 * @namespace de.regatta_hd.infoportal.control
 */
export default class DynamicPageContent extends VBox {
  // A renderer object inherits VBox's render method; null would disable rendering entirely.
  static readonly renderer = { apiVersion: 2 };

  /**
   * Returns the existing scroll delegate of the immediate parent, which must be a DynamicPage.
   *
   * @returns The owning DynamicPage's scroll delegate, without creating another scroller.
   */
  getScrollDelegate(): ScrollEnablement {
    return (this.getParent() as DynamicPage).getScrollDelegate();
  }
}
