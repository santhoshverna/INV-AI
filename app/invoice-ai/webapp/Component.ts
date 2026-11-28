import UIComponent from "sap/ui/core/UIComponent";
import type Model from "sap/ui/model/Model";
import { applyThemeMode, getStoredThemeMode } from "./model/theme";

/**
 * @namespace invoiceai.ui
 */
export default class Component extends UIComponent {
  public static metadata = {
    manifest: "json",
    interfaces: ["sap.ui.core.IAsyncContentCreation"],
  };

  public init(): void {
    // Applied before super.init() (which creates the root view) so the
    // persisted theme takes effect before first render instead of flashing
    // the bootstrap default.
    applyThemeMode(getStoredThemeMode());
    super.init();
  }

  /** Convenience accessor used by controllers instead of repeating getModel() casts. */
  public getODataModel(): Model {
    return this.getModel() as Model;
  }
}
