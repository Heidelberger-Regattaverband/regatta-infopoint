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
const MUTATION_FEEDBACK = {
  create: { success: "created", error: "createFailed" },
  update: { success: "updated", error: "updateFailed" },
  visibility: { success: "visibilityUpdated", error: "visibilityFailed" },
  delete: { success: "deleted", error: "deleteFailed" }
} as const;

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
  private saving = false;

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
            void this.deleteNotification(notification.id);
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
      void this.updateNotificationVisibility(notification.id, newState);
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
      void this.updateNotification(notification.id, { ...notification, priority: newPriority });
    }
  }

  /** Requires a nonblank title; a set notification ID selects update, otherwise creation. */
  onSaveNotification(): void {
    if (this.saving) return;
    const dialogData = this.dialogModel.getData() as NotificationDraft;

    // Validation
    if (!dialogData.title || dialogData.title.trim() === "") {
      super.showErrorMessageToast(super.i18n("notifications.validation.titleRequired"));
      return;
    }

    this.saving = true;
    const write =
      this.currentNotificationId !== undefined
        ? this.updateNotification(this.currentNotificationId, dialogData)
        : this.createNotification(dialogData);
    super.runAsync(
      write.finally(() => {
        this.saving = false;
      }),
      "Failed to save notification:"
    );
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

      try {
        await this.notificationsModel.loadData(url);
      } catch (error) {
        console.error("Failed to load notifications:", error);
        super.showErrorMessageToast(super.i18n("notifications.error.loadFailed"));
      }
    } catch (error) {
      console.error("Failed to get active regatta:", error);
      super.showErrorMessageToast(super.i18n("notifications.error.regattaFailed"));
    }
  }

  /**
   * Starts notification creation for the active regatta and closes the dialog on successful completion.
   * The promise covers regatta lookup, POST completion, and handled success/failure feedback.
   *
   * @param data - Dialog fields for title, text, priority, and visibility.
   * @returns A promise resolving after the request completes or a lookup/request failure is handled.
   * Notification-list reloading proceeds independently of this promise.
   */
  private async createNotification(data: NotificationDraft): Promise<void> {
    try {
      const regatta = await super.getActiveRegatta();
      const regattaId = regatta.id;

      await this.mutateNotification(
        "create",
        "POST",
        `/api/regattas/${regattaId}/notifications`,
        this.notificationPayload(data),
        true
      );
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
   * @returns A promise resolving after the update request and handled feedback, not after list reloading.
   */
  private async updateNotification(notificationId: number, data: NotificationDraft): Promise<void> {
    await this.mutateNotification(
      "update",
      "PUT",
      `/api/notifications/${notificationId}`,
      this.notificationPayload(data),
      true
    );
  }

  /**
   * Updates only visibility and reloads the list on success or failure to reconcile the displayed switch state.
   *
   * @param notificationId - Backend ID of the notification whose visibility is changing.
   * @param visible - Whether the notification should be publicly visible.
   * @returns A promise resolving after the update request and handled feedback; reloading runs independently.
   */
  private async updateNotificationVisibility(notificationId: number, visible: boolean): Promise<void> {
    await this.mutateNotification("visibility", "PUT", `/api/notifications/${notificationId}`, { visible });
  }

  /**
   * Deletes a previously confirmed notification and refreshes the list after backend success.
   *
   * @param notificationId - Backend ID of the notification to delete.
   * @returns A promise resolving after deletion and handled feedback, not after list reloading.
   */
  private async deleteNotification(notificationId: number): Promise<void> {
    await this.mutateNotification("delete", "DELETE", `/api/notifications/${notificationId}`);
  }

  /**
   * Normalizes selector keys while preserving the difference between omitted and null text.
   *
   * @param data - Editable notification fields from the dialog or selected notification.
   * @returns A creation payload with numeric priority, also suitable for a complete update.
   */
  private notificationPayload(data: NotificationDraft): CreateNotificationRequest {
    return {
      title: data.title,
      ...(data.text !== undefined ? { text: data.text } : {}),
      priority: Number.parseInt(String(data.priority), 10),
      visible: data.visible
    };
  }

  /**
   * Awaits one notification mutation and applies its operation-specific feedback and reload behavior.
   * Failed requests retain the edit dialog; visibility failures additionally reload the displayed switch state.
   *
   * @param operation - Operation selecting the success/error translation keys.
   * @param method - HTTP method used for the mutation.
   * @param url - Backend endpoint receiving the request.
   * @param payload - Optional JSON body; omitted for body-free deletion requests.
   * @param closeDialog - Whether to close the edit dialog after successful persistence; defaults to false.
   * @returns A promise resolving after request completion and handled feedback. List reloading runs independently.
   */
  private async mutateNotification(
    operation: keyof typeof MUTATION_FEEDBACK,
    method: "POST" | "PUT" | "DELETE",
    url: string,
    payload?: CreateNotificationRequest | UpdateNotificationRequest,
    closeDialog = false
  ): Promise<void> {
    const feedback = MUTATION_FEEDBACK[operation];
    try {
      await $.ajax({
        type: method,
        url,
        ...(payload !== undefined ? { contentType: "application/json", data: JSON.stringify(payload) } : {})
      });
      super.showSuccessMessageToast(super.i18n(`notifications.success.${feedback.success}`));
      void this.loadNotifications();
      if (closeDialog) this.closeDialog();
    } catch (error) {
      console.error(`Failed notification ${operation}:`, error);
      super.showErrorMessageToast(super.i18n(`notifications.error.${feedback.error}`));
      if (operation === "visibility") {
        void this.loadNotifications().catch((error: unknown) => console.error("Failed to revert switch state:", error));
      }
    }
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
