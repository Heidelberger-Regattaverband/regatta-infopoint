import $ from "jquery";
import Log from "sap/base/Log";
import { Button$PressEvent } from "sap/m/Button";
import { Input$SubmitEvent } from "sap/m/Input";
import NotificationList from "sap/m/NotificationList";
import type { NotificationListBase$CloseEvent } from "sap/m/NotificationListBase";
import NotificationListItem from "sap/m/NotificationListItem";
import ResponsivePopover from "sap/m/ResponsivePopover";
import Fragment from "sap/ui/core/Fragment";
import JSONModel from "sap/ui/model/json/JSONModel";
import Formatter from "../model/Formatter";
import { ModelNames } from "../model/ModelNames";
import { Routes } from "../model/Routes";
import type { Credentials } from "../model/generated/rest/Credentials";
import type { User } from "../model/generated/rest/User";
import BaseController from "./Base.controller";

/** Refresh cadence while the launchpad is visible. */
const NOTIFICATIONS_POLL_INTERVAL_MS = 60_000;

/**
 * Launchpad navigation, session login/logout, and periodically refreshed visible notifications.
 *
 * @namespace de.regatta_hd.infoportal.controller
 */
export default class LaunchpadController extends BaseController {
  readonly formatter: Formatter = Formatter;
  private readonly credentialsModel: JSONModel = new JSONModel({ username: "", password: "" });
  private readonly notificationsModel: JSONModel = new JSONModel([]);
  private notificationsTimer: number | undefined;
  private popover?: ResponsivePopover;
  private popoverPromise?: Promise<ResponsivePopover>;

  /** Registers models, checks session identity, and scopes notification polling to view visibility. */
  override onInit(): void {
    super.getView()?.addStyleClass(super.getContentDensityClass());
    super.getView()?.addEventDelegate({ onBeforeShow: this.onBeforeShow, onBeforeHide: this.onBeforeHide }, this);
    super.setViewModel(this.credentialsModel, "credentials");
    super.setViewModel(this.notificationsModel, "notifications");
    this.getIdentity();
  }

  /** Loads notifications immediately on entry and keeps a single polling timer while visible. */
  private onBeforeShow(): void {
    if (this.notificationsTimer !== undefined) {
      return;
    }
    void this.loadNotifications();
    this.notificationsTimer = globalThis.setInterval(() => {
      void this.loadNotifications();
    }, NOTIFICATIONS_POLL_INTERVAL_MS);
  }

  /** Stops background polling when the cached view is hidden. */
  private onBeforeHide(): void {
    if (this.notificationsTimer !== undefined) {
      globalThis.clearInterval(this.notificationsTimer);
      this.notificationsTimer = undefined;
    }
  }

  /** Stops polling on destruction and retains any implemented base cleanup. */
  override onExit(): void {
    this.onBeforeHide();
    super.onExit?.();
  }

  /** Opens the club-scoring table. */
  onNavToScoring(): void {
    super.getRouter().navTo(Routes.Scoring, {}, false /* history */);
  }

  /** Opens the regatta statistics view. */
  onNavToStatistics(): void {
    super.getRouter().navTo(Routes.Statistics, {}, false /* history */);
  }

  /** Opens the live monitoring dashboard. */
  onNavToMonitoring(): void {
    super.getRouter().navTo(Routes.Monitoring, {}, false /* history */);
  }

  /** Opens the active-regatta schedule. */
  onNavToSchedule(): void {
    super.getRouter().navTo(Routes.Schedule, {}, false /* history */);
  }

  /** Opens the timekeeping view. */
  onNavToTimekeeping(): void {
    super.getRouter().navTo(Routes.Timekeeping, {}, false /* history */);
  }

  /** Opens the club-conflict table. */
  onNavToProblems(): void {
    super.getRouter().navTo(Routes.Problems, {}, false /* history */);
  }

  /**
   * Moves keyboard focus from the username field to the password field.
   *
   * @param _event - Username submit event; unused because the target field is fixed.
   */
  onUserSubmit(_event: Input$SubmitEvent): void {
    super.byId("password")?.focus();
  }

  /**
   * Moves focus to the login button and submits the entered credentials.
   *
   * @param _event - Password submit event; unused because credentials are read from the model.
   */
  onPasswordSubmit(_event: Input$SubmitEvent): void {
    super.byId("login")?.focus();
    // perform login if return is pressed in password input field
    this.performLogin();
  }

  /**
   * Closes the login popover and submits the entered credentials.
   *
   * @param _event - Login-button press event; unused because credentials are read from the model.
   */
  onLoginPress(_event: Button$PressEvent): void {
    // close login popover when login button is pressed
    this.performLogin();
  }

  /**
   * Removes and destroys the dismissed notification, then posts its read acknowledgement to the backend.
   *
   * @param event - Close event whose source notification item stores the backend notification ID in its counter.
   */
  onNotificationClose(event: NotificationListBase$CloseEvent): void {
    const item = event.getSource() as NotificationListItem;
    const notificationId = item.getCounter();
    (item.getParent() as NotificationList).removeItem(item);
    item.destroy();

    $.ajax({
      type: "POST",
      url: `/api/notifications/${notificationId}/read`,
      success: () => {
        void this.loadNotifications();
      }
    });
  }

  /**
   * Refreshes visible notifications for the active regatta, logging failures without rejecting the polling task.
   *
   * @returns A promise resolving after the model loads or a lookup/request failure is logged.
   */
  private async loadNotifications(): Promise<void> {
    try {
      const regatta = await super.getActiveRegatta();
      await this.notificationsModel.loadData(`/api/regattas/${regatta.id}/visible_notifications`);
    } catch (err: unknown) {
      Log.error("Failed to load notifications", err as Error);
    }
  }

  /** Closes the login popover before submitting the entered credentials. */
  private performLogin() {
    if (this.popover) {
      this.popover.close();
      delete this.popover;
    }
    this.login();
  }

  /**
   * Logs out an authenticated user or toggles the login popover for an anonymous user.
   * Fragment loading is shared between callers and retried after failure.
   *
   * @param event - User-button press event whose source anchors the login popover when it opens.
   */
  onShowLoginPress(event: Button$PressEvent): void {
    const eventSource = event.getSource();

    if (this.isAuthenticated()) {
      this.logout();
    } else if (this.popover?.isOpen()) {
      // close login dialog if it's already open
      this.popover.close();
      delete this.popover;
    } else {
      // check if fragment is already loaded or not
      // load fragment ...
      const view = this.getView();
      this.popoverPromise ??= (
        Fragment.load({
          ...(view ? { id: view.getId() } : {}),
          name: "de.regatta_hd.infoportal.view.LoginPopover",
          controller: this
        }) as Promise<ResponsivePopover>
      ).then((popover) => {
        // ... and initialize
        super.getView()?.addDependent(popover);
        popover.addStyleClass(super.getContentDensityClass());
        return popover;
      });

      // finish loading of fragment and open it. We swallow rejections explicitly
      // (logging only) — without a `.catch` an unhandled promise rejection would
      // surface in the browser console for every fragment-load failure.
      this.popoverPromise.then(
        (popover: ResponsivePopover) => {
          this.popover = popover;
          popover.openBy(eventSource);
        },
        (err: unknown) => {
          delete this.popoverPromise;
          Log.error("Failed to load login popover fragment", err as Error);
          super.showErrorMessageToast(super.i18n("msg.loginFailed"));
        }
      );
    }
  }

  /** Submits credentials, updates session identity on success, and clears the password model immediately. */
  private login(): void {
    const credentials = this.credentialsModel.getData() as Credentials;

    // see: https://api.jquery.com/jquery.ajax/
    $.ajax({
      type: "POST",
      url: "/api/login",
      data: JSON.stringify(credentials),
      contentType: "application/json",
      success: (result: User) => {
        this.updateIdentity(true, result.username, result.scope);
        super.showSuccessMessageToast(super.i18n("msg.loginSucceeded"));
      },
      error: () => {
        super.showErrorMessageToast(super.i18n("msg.loginFailed"));
      }
    });

    // reset password
    this.credentialsModel.setProperty("/password", "");
  }

  /** Requests logout and clears the displayed identity after the backend confirms success. */
  private logout(): void {
    $.ajax({
      type: "POST",
      url: "/api/logout",
      success: () => {
        this.updateIdentity(false, "", "");
      }
    });
  }

  /** Restores the backend session identity, treating a failed identity request as anonymous. */
  private getIdentity(): void {
    $.ajax({
      type: "GET",
      url: "/api/identity",
      contentType: "application/json",
      success: (result: User) => {
        this.updateIdentity(true, result.username, result.scope);
      },
      error: () => {
        this.updateIdentity(false, "", "");
      }
    });
  }

  /**
   * Updates authentication, username, and scope fields used by launchpad bindings.
   *
   * @param authenticated - Whether the backend session is authenticated.
   * @param name - Session username, or an empty string when clearing the displayed identity.
   * @param scope - Backend-provided authorization scope, or an empty string for an anonymous identity.
   */
  private updateIdentity(authenticated: boolean, name: string, scope: string): void {
    const identityModel = super.getComponentJSONModel(ModelNames.Identity);
    identityModel.setProperty("/authenticated", authenticated);
    identityModel.setProperty("/username", name);
    identityModel.setProperty("/scope", scope);
  }

  /**
   * Reads the session flag used to choose between login and logout actions.
   *
   * @returns Whether the stored authentication flag is truthy; missing or null flags yield false.
   */
  private isAuthenticated(): boolean {
    return Boolean(this.getViewJSONModel("identity")?.getProperty("/authenticated"));
  }
}
