import $ from "jquery";
import { Button$PressEvent } from "sap/m/Button";
import { ComboBox$SelectionChangeEvent } from "sap/m/ComboBox";
import Dialog from "sap/m/Dialog";
import MessageBox from "sap/m/MessageBox";
import type { PullToRefresh$RefreshEvent } from "sap/m/PullToRefresh";
import { Switch$ChangeEvent } from "sap/m/Switch";
import { Route$MatchedEvent } from "sap/ui/core/routing/Route";
import JSONModel from "sap/ui/model/json/JSONModel";
import Formatter from "../model/Formatter";
import { Routes } from "../model/Routes";
import type { NotificationDraft } from "../model/Types";
import type { Notification } from "../model/generated/rest/Notification";
import type { CreateNotificationRequest } from "../model/generated/rest/CreateNotificationRequest";
import type { UpdateNotificationRequest } from "../model/generated/rest/UpdateNotificationRequest";
import BaseController from "./Base.controller";

const MODEL_NOTIFICATIONS: string = "notifications";

/**
 * Notification administration with create/edit dialogs, deletion, priority changes, and visibility updates.
 *
 * @namespace de.regatta_hd.infoportal.controller
 */
export default class NotificationsController extends BaseController {
  readonly formatter: Formatter = Formatter;
  private readonly notificationsModel: JSONModel = new JSONModel();
  private readonly dialogModel: JSONModel = new JSONModel();
  private currentNotificationId: number | undefined;

  /** Registers the notification and dialog models and reloads notifications whenever the route matches. */
  override onInit(): void {
    super.getView()?.addStyleClass(super.getContentDensityClass());
    super.setViewModel(this.notificationsModel, MODEL_NOTIFICATIONS);
    super.setViewModel(this.dialogModel, "dialog");
    super
      .getRouter()
      ?.getRoute(Routes.Notifications)
      ?.attachMatched((_: Route$MatchedEvent) => {
        super.runAsync(this.loadNotifications(), "Failed to load notifications:");
      }, this);
  }

  /** Uses browser history to return, falling back to the launchpad. */
  override navBack(): void {
    super.navBack(Routes.StartPage);
  }

  /** Starts asynchronous reloading of all active-regatta notifications. */
  onRefresh(): void {
    void this.loadNotifications();
  }

  /**
   * Keeps the pull indicator active until asynchronous notification loading and its existing error feedback settle.
   *
   * @param event - Pull-to-refresh event providing the indicator to reset after loading.
   */
  onPullToRefresh(event: PullToRefresh$RefreshEvent): void {
    const control = event.getSource();
    super.runAsync(
      this.loadNotifications().finally(() => control.hide()),
      "Failed to refresh notifications:"
    );
  }

  /** Opens a blank creation form without modifying an existing notification. */
  onAddNotification(): void {
    this.currentNotificationId = undefined;
    this.dialogModel.setData({
      title: "",
      text: "",
      priority: 0,
      visible: true
    });
    this.openDialog();
  }

  /**
   * Copies the selected notification into the dialog model so edits stay separate from the displayed list.
   *
   * @param event - Edit-button press event whose binding context identifies the notification to edit.
   */
  onEditNotification(event: Button$PressEvent): void {
    const notification = event.getSource().getBindingContext(MODEL_NOTIFICATIONS)?.getObject() as
      Notification | undefined;

    if (notification) {
      this.currentNotificationId = notification.id;
      this.dialogModel.setData({
        title: notification.title,
        text: notification.text,
        priority: Number.parseInt(String(notification.priority || 0), 10),
        visible: notification.visible !== false
      });
      this.openDialog();
    }
  }

  /**
   * Deletes the selected notification only after the user confirms.
   *
   * @param event - Delete-button press event whose binding context identifies the notification to confirm.
   */
  onDeleteNotification(event: Button$PressEvent): void {
    const notification = event.getSource().getBindingContext(MODEL_NOTIFICATIONS)?.getObject() as
      Notification | undefined;

    if (notification) {
      MessageBox.confirm(super.i18n("notifications.delete.message"), {
        title: super.i18n("notifications.delete.title"),
        emphasizedAction: MessageBox.Action.CANCEL,
        onClose: (action) => {
          if (action === MessageBox.Action.OK) {
            this.deleteNotification(notification.id);
          }
        }
      });
    }
  }

  /**
   * Submits the notification's new visibility flag without changing its other editable fields.
   *
   * @param event - Switch-change event providing the notification binding context and requested visibility state.
   */
  onVisibilityChange(event: Switch$ChangeEvent): void {
    const notification = event.getSource().getBindingContext(MODEL_NOTIFICATIONS)?.getObject() as
      Notification | undefined;
    const newState = event.getParameters().state || false;

    if (notification) {
      this.updateNotificationVisibility(notification.id, newState);
    }
  }

  /**
   * Sends the selected priority along with the notification's other editable fields.
   *
   * @param event - Combo-box selection event providing the notification context and numeric priority key.
   */
  onPriorityChange(event: ComboBox$SelectionChangeEvent): void {
    const notification = event.getSource().getBindingContext(MODEL_NOTIFICATIONS)?.getObject() as
      Notification | undefined;
    const newPriority = Number.parseInt(event.getParameters().selectedItem?.getKey() || "0", 10);

    if (notification) {
      this.updateNotification(notification.id, { ...notification, priority: newPriority });
    }
  }

  /** Requires a nonblank title; a set notification ID selects update, otherwise creation. */
  onSaveNotification(): void {
    const dialogData = this.dialogModel.getData() as NotificationDraft;

    // Validation
    if (!dialogData.title || dialogData.title.trim() === "") {
      super.showErrorMessageToast(super.i18n("notifications.validation.titleRequired"));
      return;
    }

    if (this.currentNotificationId !== undefined) {
      this.updateNotification(this.currentNotificationId, dialogData);
    } else {
      void this.createNotification(dialogData);
    }
  }

  /** Closes the creation/edit dialog without submitting its changes. */
  onCancelDialog(): void {
    this.closeDialog();
  }

  /**
   * Loads all active-regatta notifications, including invisible ones.
   *
   * @returns A promise resolving after the GET request completes or a loading failure is handled.
   */
  private async loadNotifications(): Promise<void> {
    try {
      const regatta = await super.getActiveRegatta();
      const regattaId = regatta.id;

      // Load all notifications for admin (including invisible ones)
      const url = `/api/regattas/${regattaId}/notifications`;

      await new Promise<void>((resolve) => {
        $.ajax({
          type: "GET",
          url: url,
          success: (notifications: Notification[]) => {
            this.notificationsModel.setData(notifications);
            resolve();
          },
          error: (xhr: JQuery.jqXHR<unknown>) => {
            console.error("Failed to load notifications:", xhr);
            super.showErrorMessageToast(super.i18n("notifications.error.loadFailed"));
            resolve();
          }
        });
      });
    } catch (error) {
      console.error("Failed to get active regatta:", error);
      super.showErrorMessageToast(super.i18n("notifications.error.regattaFailed"));
    }
  }

  /**
   * Starts notification creation for the active regatta and closes the dialog on successful completion.
   * The promise covers regatta lookup and AJAX dispatch only, not completion of the POST request.
   *
   * @param data - Dialog fields for title, text, priority, and visibility.
   * @returns A promise resolving after dispatch, or after a regatta-lookup failure is handled.
   * It does not wait for the POST request to finish.
   */
  private async createNotification(data: NotificationDraft): Promise<void> {
    try {
      const regatta = await super.getActiveRegatta();
      const regattaId = regatta.id;

      $.ajax({
        type: "POST",
        url: `/api/regattas/${regattaId}/notifications`,
        contentType: "application/json",
        data: JSON.stringify({
          title: data.title,
          ...(data.text !== undefined ? { text: data.text } : {}),
          priority: Number.parseInt(String(data.priority), 10),
          visible: data.visible
        } satisfies CreateNotificationRequest),
        success: () => {
          super.showSuccessMessageToast(super.i18n("notifications.success.created"));
          void this.loadNotifications();
          this.closeDialog();
        },
        error: (xhr: JQuery.jqXHR<unknown>) => {
          console.error("Failed to create notification:", xhr);
          super.showErrorMessageToast(super.i18n("notifications.error.createFailed"));
        }
      });
    } catch (error) {
      console.error("Failed to get active regatta:", error);
      super.showErrorMessageToast(super.i18n("notifications.error.regattaFailed"));
    }
  }

  /**
   * Submits editable fields, then refreshes the list and closes the dialog after a successful update.
   *
   * @param notificationId - Backend ID of the notification to update.
   * @param data - Replacement title, text, priority, and visibility fields; priority is parsed as a decimal integer.
   */
  private updateNotification(notificationId: number, data: NotificationDraft): void {
    $.ajax({
      type: "PUT",
      url: `/api/notifications/${notificationId}`,
      contentType: "application/json",
      data: JSON.stringify({
        title: data.title,
        ...(data.text !== undefined ? { text: data.text } : {}),
        priority: Number.parseInt(String(data.priority), 10),
        visible: data.visible
      } satisfies UpdateNotificationRequest),
      success: () => {
        super.showSuccessMessageToast(super.i18n("notifications.success.updated"));
        void this.loadNotifications();
        this.closeDialog();
      },
      error: (xhr: JQuery.jqXHR<unknown>) => {
        console.error("Failed to update notification:", xhr);
        super.showErrorMessageToast(super.i18n("notifications.error.updateFailed"));
      }
    });
  }

  /**
   * Updates only visibility and reloads the list on success or failure to reconcile the displayed switch state.
   *
   * @param notificationId - Backend ID of the notification whose visibility is changing.
   * @param visible - Whether the notification should be publicly visible.
   */
  private updateNotificationVisibility(notificationId: number, visible: boolean): void {
    $.ajax({
      type: "PUT",
      url: `/api/notifications/${notificationId}`,
      contentType: "application/json",
      data: JSON.stringify({
        visible: visible
      } satisfies UpdateNotificationRequest),
      success: () => {
        super.showSuccessMessageToast(super.i18n("notifications.success.visibilityUpdated"));
        void this.loadNotifications();
      },
      error: (xhr: JQuery.jqXHR<unknown>) => {
        console.error("Failed to update notification visibility:", xhr);
        super.showErrorMessageToast(super.i18n("notifications.error.visibilityFailed"));
        void this.loadNotifications().catch((revertError: unknown) => {
          console.error("Failed to revert switch state:", revertError);
        });
      }
    });
  }

  /**
   * Deletes a previously confirmed notification and refreshes the list after backend success.
   *
   * @param notificationId - Backend ID of the notification to delete.
   */
  private deleteNotification(notificationId: number): void {
    $.ajax({
      type: "DELETE",
      url: `/api/notifications/${notificationId}`,
      success: () => {
        super.showSuccessMessageToast(super.i18n("notifications.success.deleted"));
        void this.loadNotifications();
      },
      error: (xhr: JQuery.jqXHR<unknown>) => {
        console.error("Failed to delete notification:", xhr);
        super.showErrorMessageToast(super.i18n("notifications.error.deleteFailed"));
      }
    });
  }

  /** Opens the notification creation/edit dialog with its current dialog-model values. */
  private openDialog(): void {
    const dialog = super.byId("notificationDialog") as Dialog;
    dialog.open();
  }

  /** Closes the notification creation/edit dialog. */
  private closeDialog(): void {
    const dialog = super.byId("notificationDialog") as Dialog;
    dialog.close();
  }
}
