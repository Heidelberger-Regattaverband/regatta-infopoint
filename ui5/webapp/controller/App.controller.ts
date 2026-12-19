import MyComponent from "de/regatta_hd/infoportal/Component";
import Controller from "sap/ui/core/mvc/Controller";

/**
 * Root application-shell controller applying the component's device-specific content density.
 *
 * @namespace de.regatta_hd.infoportal.controller
 */
export default class AppController extends Controller {
  /** Applies the owning component's content-density class to the application shell. */
  override onInit(): void {
    super.getView()?.addStyleClass((this.getOwnerComponent() as MyComponent).getContentDensityClass());
  }
}
