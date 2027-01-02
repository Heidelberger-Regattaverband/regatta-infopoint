import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import vm from "node:vm";
import { ESLint } from "eslint";
import ts from "typescript";

// Exercise current TS controller code in memory, with no browser, build output,
// HTTP requests, credentials, or backend writes. UI5 objects are isolated stubs.
const modules = new Map();
const errors = [];
const routesModule = {};
const routesSource = readFileSync(new URL("../webapp/model/Routes.ts", import.meta.url), "utf8");
vm.runInNewContext(
  ts.transpileModule(routesSource, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  }).outputText,
  { exports: routesModule }
);
const { Routes } = routesModule;

const modelNamesModule = {};
vm.runInNewContext(
  ts.transpileModule(readFileSync(new URL("../webapp/model/ModelNames.ts", import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  }).outputText,
  { exports: modelNamesModule }
);
const { ModelNames } = modelNamesModule;

const eventBusModule = {};
vm.runInNewContext(
  ts.transpileModule(readFileSync(new URL("../webapp/model/EventBus.ts", import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  }).outputText,
  { exports: eventBusModule }
);
const { EventBusChannels, EventBusEvents } = eventBusModule;

const leafletState = { maps: [] };
const fakeLeaflet = {
  latLng: (lat, lng) => ({ lat, lng }),
  latLngBounds: (points) => ({ points, isValid: () => points.length > 0 }),
  layerGroup: (layers = []) => ({
    layers: [...layers],
    clearLayers() {
      this.layers = [];
      return this;
    },
    addLayer(layer) {
      this.layers.push(layer);
      return this;
    },
    eachLayer(callback) {
      this.layers.forEach(callback);
      return this;
    }
  }),
  tileLayer: (url) => ({ url }),
  circle: (position, options) => ({ position, options }),
  icon: (options) => options,
  popup: () => ({
    setContent(content) {
      this.content = content;
      return this;
    }
  }),
  marker: (position) => ({
    position,
    bindPopup(popup) {
      this.popup = popup;
      return this;
    },
    setIcon(icon) {
      this.icon = icon;
      return this;
    },
    getLatLng: () => position,
    openPopup() {}
  }),
  control: {
    layers: (_, overlays) => {
      leafletState.overlayNames = Object.keys(overlays);
      return { addTo() {} };
    },
    scale: () => ({ addTo() {} })
  },
  map: (container, options) => {
    const instance = {
      container,
      options,
      fitted: [],
      focused: [],
      removed: 0,
      resized: 0,
      getContainer: () => container,
      fitBounds(bounds) {
        this.fitted.push(bounds);
      },
      setView(position, zoom) {
        this.focused.push({ position, zoom });
      },
      invalidateSize() {
        this.resized++;
      },
      remove() {
        this.removed++;
      }
    };
    leafletState.maps.push(instance);
    return instance;
  }
};

class JSONModel {
  constructor(data = {}) {
    this.data = data;
    this.iSizeLimit = 100;
  }
  getData() {
    return this.data;
  }
  getProperty(path) {
    return path
      .split("/")
      .filter(Boolean)
      .reduce((value, key) => value?.[key], this.data);
  }
  setProperty(path, value) {
    const keys = path.split("/").filter(Boolean);
    const key = keys.pop();
    const parent = keys.reduce((current, name) => current[name], this.data);
    parent[key] = value;
    return true;
  }
  setData(data) {
    this.data = data;
  }
  setSizeLimit(limit) {
    this.iSizeLimit = limit;
  }
  setDefaultBindingMode(mode) {
    this.bindingMode = mode;
    return this;
  }
  /**
   * Simulates JSONModel loading through the shared AJAX fixture.
   * @param {string} url - Endpoint recorded by the request fixture.
   * @returns {Promise<unknown>} Completion of the simulated request and model update.
   */
  loadData(url) {
    return fakeJQuery.ajax({ type: "GET", url, success: (data) => this.setData(data) });
  }
}

const ajaxRequests = [];
const toastMessages = [];
const toastClasses = [];
const fakeJQuery = (selector) => ({ addClass: (name) => toastClasses.push({ selector, name }) });
fakeJQuery.ajax = (request) => {
  ajaxRequests.push(request);
  const success = request.success;
  const error = request.error;
  const promise = new Promise((resolve, reject) => {
    request.success = (data) => {
      success?.(data);
      resolve(data);
    };
    request.error = (failure) => {
      error?.(failure);
      reject(failure);
    };
  });
  // jQuery callback-only requests do not report native unhandled rejections.
  promise.catch(() => {});
  return promise;
};
const intervalTimers = new Map();
let nextIntervalId = 0;
const addIntervalTimer = (callback, delay) => {
  const id = nextIntervalId++;
  intervalTimers.set(id, { callback, delay });
  return id;
};
const removeIntervalTimer = (id) => intervalTimers.delete(id);

const browserListeners = new Map();
const browserCaptureListeners = new Map();
const addBrowserListener = (type, callback, capture = false) => {
  if (!browserListeners.has(type)) browserListeners.set(type, new Set());
  browserListeners.get(type).add(callback);
  if (capture) {
    if (!browserCaptureListeners.has(type)) browserCaptureListeners.set(type, new Set());
    browserCaptureListeners.get(type).add(callback);
  }
};
const removeBrowserListener = (type, callback, capture = false) => {
  if ((browserCaptureListeners.get(type)?.has(callback) ?? false) !== capture) return;
  browserListeners.get(type)?.delete(callback);
  browserCaptureListeners.get(type)?.delete(callback);
};

const popupState = { dialog: false, popover: false, toast: false };
class FakeControl {}
class FakePullToRefresh {
  hidden = 0;
  hide() {
    this.hidden++;
  }
}
class FakePopup {}
const confirmations = [];
const fakeMessageBox = {
  Action: { OK: "OK", CANCEL: "CANCEL" },
  confirm(message, options) {
    popupState.dialog = true;
    confirmations.push({ message, ...options });
  }
};

// Minimal DOM ancestry/selector behavior for keyboard-target tests; not a browser rendering fixture.
class FakeElement {
  constructor(tagName = "div", attributes = {}, parent = null) {
    this.tagName = tagName;
    this.attributes = attributes;
    this.parent = parent;
    this.scrollTop = 0;
  }
  contains(target) {
    for (let element = target; element; element = element.parent) {
      if (element === this) return true;
    }
    return false;
  }
  closest(selector) {
    for (let element = this; element; element = element.parent) {
      for (const clause of selector.split(",").map((value) => value.trim())) {
        if (clause === element.tagName) return element;
        const role = clause.match(/^\[role='([^']+)'\]$/)?.[1];
        if (role && element.attributes.role === role) return element;
        if (
          clause === "[contenteditable]:not([contenteditable='false'])" &&
          "contenteditable" in element.attributes &&
          element.attributes.contenteditable !== "false"
        ) {
          return element;
        }
        if (
          clause === "[tabindex]:not([tabindex='-1'])" &&
          "tabindex" in element.attributes &&
          element.attributes.tabindex !== "-1"
        ) {
          return element;
        }
      }
    }
    return null;
  }
}
const fakeBody = new FakeElement("body");

class FakeEventBus {
  subscriptions = [];
  published = [];
  subscribe(channel, event, callback, context) {
    this.subscriptions.push({ channel, event, callback, context });
  }
  unsubscribe(channel, event, callback, context) {
    this.subscriptions = this.subscriptions.filter(
      (entry) =>
        entry.channel !== channel || entry.event !== event || entry.callback !== callback || entry.context !== context
    );
  }
  publish(channel, event, parameters) {
    this.published.push({ channel, event });
    for (const entry of [...this.subscriptions]) {
      if (entry.channel === channel && entry.event === event)
        entry.callback.call(entry.context, channel, event, parameters);
    }
  }
}

class FakeFilter {
  constructor(info, operator, value1, value2) {
    this.info = typeof info === "string" ? { path: info, operator, value1, value2 } : info;
  }
  getFilters() {
    return this.info.filters;
  }
  getTest() {
    return this.info.test;
  }
  getPath() {
    return this.info.path;
  }
  getOperator() {
    return this.info.operator;
  }
  getValue1() {
    return this.info.value1;
  }
  isAnd() {
    return this.info.and ?? false;
  }
}

class FakeViewSettingsItem {
  constructor(settings) {
    this.settings = settings;
    this.items = [];
  }
  getKey() {
    return this.settings.key;
  }
  addItem(item) {
    this.items.push(item);
    return this;
  }
}

const filterCategoryModule = {};
vm.runInNewContext(
  ts.transpileModule(readFileSync(new URL("../webapp/controller/FilterCategory.ts", import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }
  }).outputText,
  {
    exports: filterCategoryModule,
    require: (id) => {
      if (id === "sap/m/ViewSettingsFilterItem" || id === "sap/m/ViewSettingsItem") return FakeViewSettingsItem;
      throw new Error(`Unmocked filter category dependency: ${id}`);
    }
  }
);

const searchFiltersModule = {};
vm.runInNewContext(
  ts.transpileModule(readFileSync(new URL("../webapp/model/Filters.ts", import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }
  }).outputText,
  {
    exports: searchFiltersModule,
    require: (id) => {
      if (id === "sap/ui/model/Filter") return FakeFilter;
      if (id === "sap/ui/model/FilterOperator") return { Contains: "Contains" };
      throw new Error(`Unmocked search-filter dependency: ${id}`);
    }
  }
);

class FakeSessionStorage {
  data = new Map();
  getItem(key) {
    return this.data.get(key) ?? null;
  }
  setItem(key, value) {
    this.data.set(key, value);
  }
  removeItem(key) {
    this.data.delete(key);
  }
}
let browserSessionStorage = new FakeSessionStorage();

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 3;
  static creationError;

  constructor(url) {
    if (FakeWebSocket.creationError) throw FakeWebSocket.creationError;
    this.url = url;
    this.readyState = 0;
    this.sent = [];
    this.closeCalls = 0;
    this.onopen = null;
    this.onclose = null;
    this.onmessage = null;
    this.onerror = null;
  }
  send(data) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.closeCalls++;
    this.readyState = FakeWebSocket.CLOSED;
  }
}

class Controller {
  constructor() {
    this.feedback = [];
    this.errorToasts = [];
    this.infoToasts = [];
    this.busy = [];
    this.routes = new Map();
    this.routeHandlers = new Map();
    this.models = new Map();
    this.dependents = [];
    this.control = { setBusy: (value) => this.busy.push(value) };
    this.view = {
      getId: () => "testView",
      addDependent: (content) => this.dependents.push(content),
      addStyleClass() {},
      addEventDelegate() {},
      isDestroyed: () => false,
      setModel: (model, name) => {
        this.models.set(name, model);
        return this.view;
      },
      getModel: (name) => this.models.get(name),
      byId: () => this.control
    };
    this.component = {
      getContentDensityClass: () => "sapUiSizeCozy",
      getResourceBundle: () => ({ getText: (key) => key }),
      getRouter: () => ({
        getRoute: (name) => ({
          attachMatched: (callback, context) => {
            this.routeHandlers.set(name, { callback, context });
            this.routes.set(name, callback.bind(context));
          },
          detachMatched: (callback, context) => {
            const registered = this.routeHandlers.get(name);
            if (registered?.callback === callback && registered.context === context) {
              this.routeHandlers.delete(name);
              this.routes.delete(name);
            }
          },
          attachPatternMatched: (callback, context) => this.routes.set(name, callback.bind(context))
        })
      })
    };
  }
  getView() {
    return this.view;
  }
  getOwnerComponent() {
    return this.component;
  }
  byId() {
    return this.control;
  }
  /**
   * Simulates native fragment scoping and view-dependent ownership.
   * @param {{name: string, id?: string}} options - Native fragment options.
   * @returns {Promise<object>} Content produced by the configured fragment fixture.
   */
  loadFragment(options) {
    const view = this.getView();
    if (!view) throw new Error("Calling 'loadFragment' without a view attached is not supported!");
    return Promise.resolve()
      .then(() =>
        this.fragmentLoader({
          ...options,
          id: options.id ?? view.getId(),
          controller: this
        })
      )
      .then((content) => {
        view.addDependent(content);
        return content;
      });
  }
}

// UI5 events support both accessors; fixtures must not depend on which one a handler uses.
function controlEvent(parameters, source) {
  return {
    getSource: () => source,
    getParameter: (name) => parameters[name],
    getParameters: () => parameters
  };
}

function loadController(name) {
  if (modules.has(name)) return modules.get(name);
  const filename = new URL(`../webapp/controller/${name}.controller.ts`, import.meta.url);
  const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }
  });
  const module = { exports: {} };
  const require = (id) => {
    if (id === "sap/ui/core/mvc/Controller") return Controller;
    if (id === "sap/ui/model/json/JSONModel") return JSONModel;
    if (id === "sap/ui/model/BindingMode") return { OneWay: "OneWay" };
    if (id === "jquery") return fakeJQuery;
    if (id === "sap/m/MessageToast")
      return {
        show: (message) => {
          toastMessages.push(message);
          popupState.toast = true;
        }
      };
    if (id === "sap/ui/core/Control") return FakeControl;
    if (id === "sap/m/PullToRefresh") return FakePullToRefresh;
    if (id === "sap/m/GroupHeaderListItem")
      return class {
        constructor(settings) {
          this.settings = settings;
        }
        getTitle() {
          return this.settings.title;
        }
      };
    if (id === "sap/m/Dialog") return class {};
    if (id === "sap/m/ViewSettingsFilterItem" || id === "sap/m/ViewSettingsItem") return FakeViewSettingsItem;
    if (id === "sap/ui/model/Filter") return FakeFilter;
    if (id === "sap/m/MessageBox") return fakeMessageBox;
    if (id === "sap/m/InstanceManager") {
      return {
        hasOpenDialog: () => popupState.dialog,
        hasOpenPopover: () => popupState.popover || popupState.toast,
        getOpenPopovers: () => [
          ...(popupState.popover ? [new FakeControl()] : []),
          ...(popupState.toast ? [new FakePopup()] : [])
        ]
      };
    }
    if (id === "sap/ui/model/FilterOperator") return { Contains: "Contains", EQ: "EQ" };
    if (id === "sap/ui/model/Sorter") {
      return class {
        constructor(path, descending) {
          this.sPath = path;
          this.bDescending = descending;
        }
      };
    }
    if (id === "sap/base/Log") return { debug() {}, error: (...args) => errors.push(args) };
    if (id === "leaflet") return fakeLeaflet;
    if (id === "sap/ui/core/Fragment") return { load: (options) => options.controller.loadFragment(options) };
    if (id === "sap/ui/core/library") {
      return { SortOrder: { None: "None", Ascending: "Ascending", Descending: "Descending" } };
    }
    if (id === "./Base.controller") return loadController("Base");
    if (id === "./BaseTable.controller") {
      if (name === "RacesTable" || name === "HeatsTable") return loadController("BaseTable");
      return class extends loadController("Base") {
        viewSettingsDialogPromises = new Map();
        init(table) {
          this.table = table;
          this.filters = [];
          this.searchFilters = [];
        }
        sortTable() {}
        getViewSettingsDialog(name) {
          return loadController("BaseTable").prototype.getViewSettingsDialog.call(this, name);
        }
        openSortDialog(name) {
          return loadController("BaseTable").prototype.openSortDialog.call(this, name);
        }
        setSearchFilters(filters) {
          loadController("BaseTable").prototype.setSearchFilters.call(this, filters);
        }
        applyFilters() {
          loadController("BaseTable").prototype.applyFilters.call(this);
        }
        onExit() {
          this.baseExitCalled = true;
        }
      };
    }
    if (id === "../model/ModelNames") return modelNamesModule;
    if (id === "../model/EventBus") return eventBusModule;
    if (id === "../model/Filters") return searchFiltersModule;
    if (id === "./FilterCategory") return filterCategoryModule;
    if (id === "../model/Formatter") return name === "HeatsTable" || name === "Timekeeping" ? loadFormatter() : {};
    if (id === "../model/Routes") return routesModule;
    if (id === "sap/ui/core/routing/History") return {};
    throw new Error(`Unmocked controller dependency: ${id}`);
  };
  vm.runInNewContext(
    outputText,
    {
      module,
      exports: module.exports,
      require,
      WebSocket: FakeWebSocket,
      get sessionStorage() {
        return browserSessionStorage;
      },
      Element: FakeElement,
      document: { body: fakeBody },
      location: { protocol: "https:", host: "test.invalid" },
      addEventListener: addBrowserListener,
      removeEventListener: removeBrowserListener,
      setInterval: addIntervalTimer,
      clearInterval: removeIntervalTimer,
      window: { addEventListener: addBrowserListener, removeEventListener: removeBrowserListener },
      console: { error: (...args) => errors.push(args), debug() {}, warn() {} }
    },
    { filename: filename.pathname }
  );
  const controller = module.exports.default;
  modules.set(name, controller);
  return controller;
}

const BaseController = loadController("Base");
const originalToastHelpers = {
  info: BaseController.prototype.showInfoMessageToast,
  error: BaseController.prototype.showErrorMessageToast,
  success: BaseController.prototype.showSuccessMessageToast
};
BaseController.prototype.showDataUpdatedMessage = function (succeeded) {
  this.feedback.push(succeeded);
};
BaseController.prototype.showErrorMessageToast = function (message) {
  this.errorToasts.push(message);
  popupState.toast = true;
};
BaseController.prototype.showInfoMessageToast = function (message) {
  this.infoToasts.push(message);
  popupState.toast = true;
};

for (const [name, loader, dual] of [
  ["RacesTable", "loadRacesModel", false],
  ["HeatsTable", "loadHeatsModel", false],
  ["AthletesTable", "loadModel", false],
  ["ClubsTable", "loadModel", false],
  ["RaceDetails", "loadRaceModel", false],
  ["HeatDetails", "loadHeatModel", false],
  ["AthleteDetails", "loadData", true],
  ["ClubDetails", "loadData", true],
  ["ScheduleTable", "loadScheduleModel", false],
  ["ScoringTable", "loadScoringModel", false]
]) {
  test(`${name} refresh disables/restores once and reports success, failure, or rejection once`, async () => {
    const cases = dual
      ? [
          [true, true],
          [true, false],
          [false, true],
          [false, false]
        ]
      : [true, false];
    for (const outcome of [...cases, new Error("Synthetic refresh failure")]) {
      const controller = new (loadController(name))();
      const enabled = [];
      let resolve, reject;
      const pending = new Promise((done, fail) => {
        resolve = done;
        reject = fail;
      });
      let loads = 0;
      controller[loader] = () => {
        loads++;
        return pending;
      };
      const beforeErrors = errors.length;
      const result = controller.onRefreshButtonPress({
        getSource: () => ({ setEnabled: (value) => enabled.push(value) })
      });
      assert.deepEqual(enabled, [false]);
      assert.equal(loads, 1);
      assert.deepEqual(controller.feedback, []);
      if (outcome instanceof Error) reject(outcome);
      else resolve(outcome);
      await result;
      await setImmediate();
      assert.deepEqual(enabled, [false, true]);
      assert.deepEqual(controller.feedback, [
        outcome instanceof Error ? false : dual ? outcome[0] && outcome[1] : outcome
      ]);
      assert.equal(errors.length - beforeErrors, outcome instanceof Error ? 1 : 0);
    }
  });
}

test("refresh helper handles synchronous loader throws and suppresses late rejection feedback after destruction", async () => {
  const controller = new BaseController();
  const enabled = [];
  const button = { setEnabled: (value) => enabled.push(value) };
  await controller.refreshWithFeedback(
    button,
    () => {
      throw new Error("Synchronous failure");
    },
    "Refresh:"
  );
  assert.deepEqual(enabled, [false, true]);
  assert.deepEqual(controller.feedback, [false]);
  let reject;
  const pending = new Promise((_, fail) => {
    reject = fail;
  });
  const task = controller.refreshWithFeedback(button, () => pending, "Refresh:");
  controller.view.isDestroyed = () => true;
  const beforeErrors = errors.length;
  reject(new Error("Late failure"));
  await task;
  assert.deepEqual(enabled, [false, true, false, true]);
  assert.deepEqual(controller.feedback, [false]);
  assert.equal(errors.length, beforeErrors + 1);
});

const pullRefreshPages = [
  ["RacesTable", "loadRacesModel"],
  ["HeatsTable", "loadHeatsModel"],
  ["AthletesTable", "loadModel"],
  ["ClubsTable", "loadModel"],
  ["ScheduleTable", "loadScheduleModel"],
  ["ScoringTable", "loadScoringModel"],
  ["Statistics", "loadStatistics"],
  ["Problems", "loadProblems"]
];

const pullRefreshDetails = [
  ["RaceDetails", "loadRaceModel"],
  ["HeatDetails", "loadHeatModel"]
];

for (const [name, loader] of [...pullRefreshPages, ...pullRefreshDetails]) {
  test(`${name} pull-to-refresh reloads once and resets after success, failure, or rejection`, async () => {
    for (const outcome of [true, false, new Error("Synthetic pull refresh failure")]) {
      const controller = new (loadController(name))();
      const control = new FakePullToRefresh();
      let resolve, reject;
      const pending = new Promise((done, fail) => {
        resolve = done;
        reject = fail;
      });
      let loads = 0;
      controller[loader] = () => {
        loads++;
        return pending;
      };
      const beforeErrors = errors.length;
      assert.equal(controller.onPullToRefresh({ getSource: () => control }), undefined);
      assert.equal(loads, 1);
      assert.equal(control.hidden, 0, "indicator stays active while loading");
      assert.deepEqual(controller.feedback, []);
      if (outcome instanceof Error) reject(outcome);
      else resolve(outcome);
      await setImmediate();
      assert.equal(control.hidden, 1);
      assert.deepEqual(controller.feedback, [outcome instanceof Error ? false : outcome]);
      assert.equal(errors.length - beforeErrors, outcome instanceof Error ? 1 : 0);
    }
  });
}

for (const name of ["ClubDetails", "AthleteDetails"]) {
  test(`${name} pull refresh waits for both models and resets after success, partial failure, or rejection`, async () => {
    for (const outcome of [
      [true, true],
      [true, false],
      [false, true],
      [false, false],
      new Error("Synthetic detail refresh failure")
    ]) {
      const controller = new (loadController(name))();
      const control = new FakePullToRefresh();
      let resolve, reject;
      const pending = new Promise((done, fail) => {
        resolve = done;
        reject = fail;
      });
      let loads = 0;
      controller.loadData = () => {
        loads++;
        return pending;
      };
      const beforeErrors = errors.length;
      assert.equal(controller.onPullToRefresh({ getSource: () => control }), undefined);
      assert.equal(loads, 1);
      assert.equal(control.hidden, 0);
      assert.deepEqual(controller.feedback, []);
      if (outcome instanceof Error) reject(outcome);
      else resolve(outcome);
      await setImmediate();
      assert.equal(control.hidden, 1);
      assert.deepEqual(controller.feedback, [outcome instanceof Error ? false : outcome[0] && outcome[1]]);
      assert.equal(errors.length - beforeErrors, outcome instanceof Error ? 1 : 0);
    }
  });
}

test("club details pull refresh reloads the current club and entries without changing search or navigation", async () => {
  const controller = new (loadController("ClubDetails"))();
  controller.onInit();
  controller.clubId = "47";
  controller.component.getActiveRegatta = async () => new JSONModel({ id: 7 });
  const navigationModels = new Map([
    [ModelNames.RaceNavigation, new JSONModel({ disabled: true, back: Routes.Clubs })],
    [ModelNames.HeatNavigation, new JSONModel({ disabled: true, back: Routes.Clubs })]
  ]);
  const navigationData = [...navigationModels.values()].map((model) => model.getData());
  controller.component.getModel = (name) => navigationModels.get(name);
  const filterCalls = [];
  controller.table = { getBinding: () => ({ filter: (filters) => filterCalls.push(filters) }) };
  controller.onSearchFieldLiveChange(controlEvent({ newValue: "Ada" }));
  const searchFilters = filterCalls[0];
  const urls = [];
  const entries = [{ id: 11, race: { id: 101 } }];
  const club = { id: 47, longName: "Updated club" };
  for (const [name, data] of [
    ["entries", entries],
    ["club", club]
  ]) {
    const model = controller.models.get(name);
    model.loadData = async (url) => {
      urls.push(url);
      model.setData(data);
    };
  }
  const control = new FakePullToRefresh();
  controller.onPullToRefresh({ getSource: () => control });
  await setImmediate();
  assert.deepEqual(urls, ["/api/regattas/7/clubs/47/entries", "/api/regattas/7/clubs/47"]);
  assert.equal(controller.models.get("entries").getData(), entries);
  assert.equal(controller.models.get("club").getData(), club);
  assert.equal(filterCalls.length, 1);
  assert.equal(filterCalls[0], searchFilters);
  assert.ok([...navigationModels.values()].every((model, index) => model.getData() === navigationData[index]));
  assert.equal(controller.clubId, "47");
  assert.equal(control.hidden, 1);
  assert.deepEqual(controller.feedback, [true]);
});

test("athlete details pull refresh reloads the current athlete and entries without changing navigation state", async () => {
  const controller = new (loadController("AthleteDetails"))();
  controller.onInit();
  controller.athleteId = "47";
  controller.component.getActiveRegatta = async () => new JSONModel({ id: 7 });
  const navigationModels = new Map([
    [ModelNames.RaceNavigation, new JSONModel({ disabled: true, back: Routes.Athletes })],
    [ModelNames.HeatNavigation, new JSONModel({ disabled: true, back: Routes.Athletes })]
  ]);
  const navigationData = [...navigationModels.values()].map((model) => model.getData());
  controller.component.getModel = (name) => navigationModels.get(name);
  const urls = [];
  const entries = [{ id: 11, race: { id: 101 } }];
  const athlete = { id: 47, firstName: "Ada", lastName: "Updated", year: 2000, club: { id: 7 } };
  for (const [name, data] of [
    ["entries", entries],
    ["athlete", athlete]
  ]) {
    const model = controller.models.get(name);
    model.loadData = async (url) => {
      urls.push(url);
      model.setData(data);
    };
  }
  const control = new FakePullToRefresh();
  controller.onPullToRefresh({ getSource: () => control });
  await setImmediate();
  assert.deepEqual(urls, ["/api/regattas/7/athletes/47/entries", "/api/regattas/7/athletes/47"]);
  assert.equal(controller.models.get("entries").getData(), entries);
  assert.equal(controller.models.get("athlete").getData(), athlete);
  assert.ok([...navigationModels.values()].every((model, index) => model.getData() === navigationData[index]));
  assert.equal(controller.athleteId, "47");
  assert.equal(control.hidden, 1);
  assert.deepEqual(controller.feedback, [true]);
  const navigations = [];
  controller.component.getRouter = () => ({ navTo: (route, params) => navigations.push({ route, params }) });
  controller.onClubPress();
  assert.deepEqual(
    navigations.map(({ route, params }) => ({ route, params: { ...params } })),
    [{ route: Routes.ClubDetails, params: { clubId: 7 } }]
  );
});

test("pull refresh helper resets after synchronous loader throws and suppresses late failure feedback", async () => {
  const controller = new BaseController();
  const control = new FakePullToRefresh();
  await controller.refreshWithFeedback(
    control,
    () => {
      throw new Error("Synchronous pull failure");
    },
    "Refresh:"
  );
  assert.equal(control.hidden, 1);
  assert.deepEqual(controller.feedback, [false]);
  controller.view.isDestroyed = () => true;
  await controller.refreshWithFeedback(control, () => Promise.reject(new Error("Late pull failure")), "Refresh:");
  assert.equal(control.hidden, 2);
  assert.deepEqual(controller.feedback, [false]);
});

test("race and heat table identifiers retain labels, phone-only description hiding, and cancellation styling", () => {
  for (const [file, model, racePath, title] of [
    ["RacesTable.view.xml", "races", "", "{path:'races>',formatter:'.formatter.raceLabel'}"],
    [
      "HeatsTable.fragment.xml",
      "heats",
      "race/",
      "{path:'heats>race',formatter:'.formatter.nrRaceLabel'}, {path:'heats>',formatter:'.formatter.heatLabel'}"
    ]
  ]) {
    const source = readFileSync(new URL(`../webapp/view/${file}`, import.meta.url), "utf8");
    const cells = source.match(/<cells>([\s\S]*?)<\/cells>/)?.[1];
    assert.ok(cells, file);
    assert.doesNotMatch(cells, /<VBox\b/, file);
    const identifier = cells.match(/<ObjectIdentifier\b[\s\S]*?\/>/)?.[0];
    assert.ok(identifier, file);
    assert.equal(identifier.match(/\btitle="([^"]*)"/)?.[1], title, file);
    assert.doesNotMatch(identifier, /titleActive="true"|class="bold"/, file);
    const text = identifier.match(/\btext="([^"]*)"/)?.[1];
    assert.ok(text, file);
    assert.match(text, /^\{=[\s\S]*\}$/, file);
    const expression = text
      .slice(2, -1)
      .replaceAll("%{device>/system/phone}", "phone")
      .replaceAll(`%{${model}>${racePath}longLabel}`, "longLabel")
      .replaceAll(`%{${model}>${racePath}comment}`, "comment");
    for (const [phone, longLabel, comment, expected] of [
      [false, "Masters & Seniors", "A-K", "Masters & Seniors A-K"],
      [false, "Masters", "", "Masters "],
      [true, "Masters", "A-K", ""]
    ]) {
      assert.equal(vm.runInNewContext(expression, { phone, longLabel, comment }), expected, file);
    }
    assert.match(source, /<ColumnListItem type="Navigation"/, file);
    assert.ok(source.includes(`value="{=\${${model}>cancelled}?'true':'false'}"`), file);
  }
  const css = readFileSync(new URL("../webapp/css/style.css", import.meta.url), "utf8");
  assert.match(css, /\[data-cancelled="true"\] \.sapMText\s*\{\s*text-decoration: line-through;/);
});

test("race detail boat identifiers retain boat and crew bindings without hiding crews on phones", () => {
  const source = readFileSync(new URL("../webapp/view/RaceDetails.view.xml", import.meta.url), "utf8");
  const cells = source.match(/<cells>([\s\S]*?)<\/cells>/)?.[1];
  assert.ok(cells);
  assert.doesNotMatch(cells, /<VBox\b/);
  const identifier = cells.match(/<ObjectIdentifier\b[\s\S]*?\/>/)?.[0];
  assert.ok(identifier);
  assert.equal(
    identifier.match(/\btitle="([^"]*)"/)?.[1],
    "{parts:[{path:'race>/groupMode'},{path:'raceEntries>'}],formatter:'.formatter.boatLabel'}"
  );
  assert.equal(identifier.match(/\btext="([^"]*)"/)?.[1], "{path:'raceEntries>crew',formatter:'.formatter.crewLabel'}");
  assert.doesNotMatch(identifier, /titleActive="true"|class="bold"|device>\/system\/phone/);
  assert.match(source, /value="\{=\$\{raceEntries>cancelled\}\?'true':'false'\}"/);
  assert.match(source, /type="\{=\$\{raceEntries>\/heatsCount\}>0\?'Navigation':'Inactive'\}"/);
});

test("heat detail identifiers retain crews on phones, result/delta bindings, and cancellation styling", () => {
  const source = readFileSync(new URL("../webapp/view/HeatDetails.view.xml", import.meta.url), "utf8");
  const cells = source.match(/<cells>([\s\S]*?)<\/cells>/)?.[1];
  assert.ok(cells);
  const identifiers = cells.match(/<ObjectIdentifier\b[\s\S]*?\/>/g);
  assert.equal(identifiers?.length, 2);
  const [identifier, resultIdentifier] = identifiers;
  assert.ok(identifier);
  assert.equal(
    identifier.match(/\btitle="([^"]*)"/)?.[1],
    "{parts:[{path:'heat>/race/groupMode'},{path:'heatEntries>entry'}],formatter:'.formatter.boatLabel'}"
  );
  assert.equal(
    identifier.match(/\btext="([^"]*)"/)?.[1],
    "{path:'heatEntries>entry/crew',formatter:'.formatter.crewLabel'}"
  );
  assert.doesNotMatch(identifier, /titleActive="true"|class="bold"|device>\/system\/phone/);
  assert.match(source, /value="\{=\$\{heatEntries>entry\/cancelled\}\?'true':'false'\}"/);
  assert.doesNotMatch(cells, /<VBox\b/);
  assert.equal(resultIdentifier.match(/\btitle="([^"]*)"/)?.[1], "{heatEntries>result/result}");
  const deltaBinding = resultIdentifier.match(/\btext="([^"]*)"/)?.[1];
  assert.equal(deltaBinding, "{=${heatEntries>result/delta}?${heatEntries>result/delta}:''}");
  assert.match(resultIdentifier, /class="sapUiTinyMarginEnd"/);
  assert.doesNotMatch(resultIdentifier, /titleActive="true"|device>\/system\/phone/);
  const expression = deltaBinding.slice(2, -1).replaceAll("${heatEntries>result/delta}", "delta");
  for (const [delta, expected] of [
    ["+1.23", "+1.23"],
    ["", ""],
    [undefined, ""]
  ]) {
    assert.equal(vm.runInNewContext(expression, { delta }), expected);
  }
});

test("club detail boat identifiers retain bibs, crews on phones, and entry/race cancellation", () => {
  const source = readFileSync(new URL("../webapp/view/ClubDetails.view.xml", import.meta.url), "utf8");
  assert.match(
    source,
    /<Column hAlign="Begin" width="auto" autoPopinWidth="12" importance="High" popinDisplay="Inline">/,
    "the flexible boat column reserves enough width for the Heats pop-in breakpoint"
  );
  const cells = source.match(/<cells>([\s\S]*?)<\/cells>/)?.[1];
  assert.ok(cells);
  assert.doesNotMatch(cells, /<VBox\b/);
  const identifier = cells.match(/<ObjectIdentifier\b[\s\S]*?\/>/)?.[0];
  assert.ok(identifier);
  assert.equal(
    identifier.match(/\btitle="([^"]*)"/)?.[1],
    "{parts:[{path:'entries>race/groupMode'},{path:'entries>'}],formatter:'.formatter.bibBoatLabel'}"
  );
  assert.equal(identifier.match(/\btext="([^"]*)"/)?.[1], "{path:'entries>crew',formatter:'.formatter.crewLabel'}");
  assert.doesNotMatch(identifier, /titleActive="true"|class="bold"|device>\/system\/phone/);
  assert.match(source, /value="\{=\$\{entries>cancelled\}\|\|\$\{entries>race\/cancelled\}\?'true':'false'\}"/);
  assert.match(source, /<ColumnListItem\s+type="Navigation"/);
  assert.match(source, /itemPress="\.onSelectionChange"/);
});

test("main table pages put touch-enabled pull-to-refresh first in the page's scrolling content", () => {
  for (const [name] of [...pullRefreshPages, ["Notifications"], ["Monitoring"]]) {
    const source = readFileSync(new URL(`../webapp/view/${name}.view.xml`, import.meta.url), "utf8");
    assert.match(
      source,
      /<content>\s*<PullToRefresh visible="\{device>\/support\/touch\}" refresh="\.onPullToRefresh"\s*\/>/,
      name
    );
    assert.doesNotMatch(source, /enableScrolling="false"|<ScrollContainer/, name);
    const tableSource =
      name === "HeatsTable"
        ? readFileSync(new URL("../webapp/view/HeatsTable.fragment.xml", import.meta.url), "utf8")
        : source;
    assert.match(
      tableSource,
      /press="\.(?:onRefreshButtonPress|onRefresh|onStatusButtonPress)"/,
      `${name} retains its refresh/reconnect button`
    );
  }
});

test("all DynamicPages initialize phone headers collapsed once and allow native expansion", () => {
  const viewDirectory = new URL("../webapp/view/", import.meta.url);
  const dynamicPages = [];
  for (const file of readdirSync(viewDirectory).filter((name) => name.endsWith(".view.xml"))) {
    const source = readFileSync(new URL(file, viewDirectory), "utf8");
    const pageTag = source.match(/<f:DynamicPage\b(?:[^>"']|"[^"]*"|'[^']*')*>/)?.[0];
    if (!pageTag) continue;
    dynamicPages.push(file);
    const expression = pageTag.match(/headerExpanded="\{:=\s*([^"]*?)\s*\}"/)?.[1];
    assert.ok(expression, `${file} uses a one-time expression so user toggles remain independent`);
    assert.match(expression, /^!%\{device>\/system\/phone\}$/);
    for (const phone of [true, false]) {
      assert.equal(
        vm.runInNewContext(expression.replace("%{device>/system/phone}", "phone"), { phone }),
        !phone,
        `${file}: initial header state for phone=${phone}`
      );
    }
    assert.match(pageTag, /toggleHeaderOnTitleClick="true"/, `${file} keeps metadata accessible by expansion`);
    assert.match(pageTag, /class="sapUiNoContentPadding"/);
    assert.doesNotMatch(source, /<f:snappedTitleOnMobile\b/, `${file} retains snapped headings and actions`);
  }
  assert.deepEqual(dynamicPages.sort(), [
    "AthleteDetails.view.xml",
    "ClubDetails.view.xml",
    "HeatDetails.view.xml",
    "RaceDetails.view.xml"
  ]);
});

test("detail views put touch-enabled pull-to-refresh before their tables inside the DynamicPage's scrolling content", () => {
  for (const [name] of pullRefreshDetails) {
    const source = readFileSync(new URL(`../webapp/view/${name}.view.xml`, import.meta.url), "utf8");
    const pageTag = source.match(/<Page\b(?:[^>"']|"[^"]*"|'[^']*')*>/)?.[0];
    assert.ok(pageTag);
    assert.match(pageTag, /enableScrolling="false"/);
    assert.doesNotMatch(source, /<ScrollContainer/);
    assert.match(source, /xmlns:control="de\.regatta_hd\.infoportal\.control"/);
    assert.match(
      source,
      /<f:content>\s*<control:DynamicPageContent renderType="Bare" width="100%">\s*<PullToRefresh visible="\{device>\/support\/touch\}" refresh="\.onPullToRefresh"\s*\/>\s*<Table/
    );
    assert.match(source, /press="\.onRefreshButtonPress"/, `${name} retains the refresh button`);
    for (const handler of ["onFirstPress", "onPreviousPress", "onNextPress", "onLastPress", "onNavBack"]) {
      assert.match(source, new RegExp(`(?:press|navButtonPress)="\\.${handler}"`));
    }
  }
});

for (const [name, entity, handlers, sticky] of [
  ["ClubDetails", "club", ["onCityPress", "onAthletesPress"], "ColumnHeaders,HeaderToolbar"],
  ["AthleteDetails", "athlete", ["onClubPress"], "ColumnHeaders,HeaderToolbar"]
]) {
  test(`${name} puts touch-enabled pull-to-refresh in its existing DynamicPage without another scroller`, () => {
    const source = readFileSync(new URL(`../webapp/view/${name}.view.xml`, import.meta.url), "utf8");
    assert.match(source, /xmlns:control="de\.regatta_hd\.infoportal\.control"/);
    assert.doesNotMatch(source, /<Page\b|<ScrollContainer\b/);
    assert.match(
      source,
      new RegExp(
        `<f:content>\\s*<control:DynamicPageContent renderType="Bare" width="100%">\\s*<PullToRefresh visible="\\{device>\\/support\\/touch\\}" refresh="\\.onPullToRefresh"\\s*\\/>\\s*<Table\\s+id="${entity}EntriesTable"`
      )
    );
    for (const handler of ["onRefreshButtonPress", "onNavBack", "onSelectionChange", ...handlers]) {
      assert.match(source, new RegExp(`(?:press|itemPress)="\\.${handler}"`));
    }
    if (entity === "club") assert.match(source, /liveChange="\.onSearchFieldLiveChange"/);
    assert.ok(source.includes(`sticky="${sticky}"`));
  });

  test(`${name} keeps table actions together in a right-aligned sticky toolbar, separate from navigation`, () => {
    const source = readFileSync(new URL(`../webapp/view/${name}.view.xml`, import.meta.url), "utf8");
    const title = source.match(/<f:DynamicPageTitle>([\s\S]*?)<\/f:DynamicPageTitle>/)?.[1];
    const table = source.match(/<Table\b[\s\S]*?<\/Table>/)?.[0];
    const toolbar = table?.match(/<headerToolbar>([\s\S]*?)<\/headerToolbar>/)?.[1];
    assert.ok(title);
    assert.ok(toolbar);
    assert.doesNotMatch(title, /onRefreshButtonPress|onTableDetailsPress/);
    assert.match(title, /<f:navigationActions>[\s\S]*?press="\.onNavBack"[\s\S]*?<\/f:navigationActions>/);
    assert.match(table, /sticky="ColumnHeaders,HeaderToolbar"/);
    assert.match(toolbar, /<OverflowToolbar>/);
    const spacer = toolbar.indexOf("<ToolbarSpacer");
    const toggle = toolbar.indexOf("<ToggleButton");
    const refresh = toolbar.indexOf('press=".onRefreshButtonPress"');
    assert.ok(spacer >= 0 && spacer < toggle && toggle < refresh, "spacer, details toggle, then refresh");
    assert.ok(toolbar.includes(`press=".onTableDetailsPress($event, '${entity}EntriesTable')"`));
    assert.equal([...source.matchAll(/press="\.onRefreshButtonPress"/g)].length, 1);
    assert.equal([...source.matchAll(/press="\.onTableDetailsPress\(/g)].length, 1);
  });
}

test("dynamic-page content reuses its parent's scroll delegate without creating a nested scroller", () => {
  class FakeVBox {
    getParent() {
      return this.parent;
    }
  }
  const module = { exports: {} };
  const source = readFileSync(new URL("../webapp/control/DynamicPageContent.ts", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }
  });
  vm.runInNewContext(outputText, {
    module,
    exports: module.exports,
    require: (id) => {
      assert.equal(id, "sap/m/VBox", "no additional scrolling implementation is imported");
      return FakeVBox;
    }
  });
  const renderer = module.exports.default.renderer;
  assert.equal(typeof renderer, "object", "declare a renderer that inherits VBox's rendering");
  assert.notEqual(renderer, null, "null disables rendering, hiding both the table and pull indicator");
  assert.deepEqual({ ...renderer }, { apiVersion: 2 }, "inherit VBox's render method using the current renderer API");
  const content = new module.exports.default();
  const delegate = {};
  content.parent = { getScrollDelegate: () => delegate };
  assert.equal(content.getScrollDelegate(), delegate);
  const replacement = {};
  content.parent = { getScrollDelegate: () => replacement };
  assert.equal(content.getScrollDelegate(), replacement, "the current parent supplies the delegate");
});

test("all 14 refresh views use native UI5 controls with touch-capability visibility rather than phone classification", () => {
  for (const [name] of [
    ...pullRefreshPages,
    ...pullRefreshDetails,
    ["ClubDetails"],
    ["AthleteDetails"],
    ["Notifications"],
    ["Monitoring"]
  ]) {
    const source = readFileSync(new URL(`../webapp/view/${name}.view.xml`, import.meta.url), "utf8");
    const tags = source.match(/<PullToRefresh\b(?:[^>"']|"[^"]*"|'[^']*')*\/>/g) ?? [];
    assert.equal(tags.length, 1, name);
    const path = tags[0].match(/visible="\{device>([^}]+)\}"/)?.[1];
    assert.equal(path, "/support/touch");
    for (const system of [{ phone: true }, { tablet: true }, { desktop: true, combi: true }, { phone: false }]) {
      for (const touch of [true, false]) {
        const device = new JSONModel({ support: { touch }, system });
        assert.equal(device.getProperty(path), touch, `${name}: capability is independent of device classification`);
      }
    }
  }
});

test("detail pull refresh reloads the current selection or deep link without changing navigation state", async () => {
  for (const [name, kind, entriesName] of [
    ["RaceDetails", "race", "raceEntries"],
    ["HeatDetails", "heat", "heatEntries"]
  ]) {
    for (const fromList of [true, false]) {
      const controller = new (loadController(name))();
      const selection = new JSONModel(fromList ? { id: 47 } : {});
      const navigation = new JSONModel({ isFirst: true, isLast: false, disabled: !fromList, back: Routes.Races });
      const selectionData = selection.getData();
      const navigationData = navigation.getData();
      controller.component.getModel = (name) => (name === kind ? selection : navigation);
      controller[`${kind}Id`] = 7;
      const entries = new JSONModel();
      const urls = [];
      entries.loadData = async (url) => urls.push(url);
      controller.models.set(entriesName, entries);
      const control = new FakePullToRefresh();
      controller.onPullToRefresh({ getSource: () => control });
      await setImmediate();
      assert.deepEqual(urls, [`/api/${kind}s/${fromList ? 47 : 7}`]);
      assert.equal(control.hidden, 1);
      assert.deepEqual(controller.feedback, [true]);
      assert.equal(selection.getData(), selectionData);
      assert.equal(navigation.getData(), navigationData);
    }
  }
});

test("notifications pull refresh waits for AJAX completion and resets after loading failures", async () => {
  for (const outcome of ["success", "request failure", "regatta failure"]) {
    const controller = new (loadController("Notifications"))();
    const control = new FakePullToRefresh();
    controller.component.getActiveRegatta = () =>
      outcome === "regatta failure"
        ? Promise.reject(new Error("Synthetic regatta failure"))
        : Promise.resolve(new JSONModel({ id: 7 }));
    const beforeRequests = ajaxRequests.length;
    assert.equal(controller.onPullToRefresh({ getSource: () => control }), undefined);
    await setImmediate();
    if (outcome === "regatta failure") {
      assert.equal(ajaxRequests.length, beforeRequests);
    } else {
      assert.equal(ajaxRequests.length, beforeRequests + 1);
      const request = ajaxRequests.at(-1);
      assert.equal(request.type, "GET");
      assert.equal(request.url, "/api/regattas/7/notifications");
      assert.equal(control.hidden, 0, "indicator must not reset at AJAX dispatch");
      if (outcome === "success") {
        const notifications = [{ id: 47, title: "Updated notification" }];
        request.success(notifications);
        assert.equal(controller.notificationsModel.getData(), notifications);
      } else {
        request.error({ status: 503 });
      }
      await setImmediate();
    }
    assert.equal(control.hidden, 1);
    assert.deepEqual(controller.feedback, [], "notification loader retains its existing feedback");
    assert.deepEqual(
      controller.errorToasts,
      outcome === "success"
        ? []
        : [outcome === "regatta failure" ? "notifications.error.regattaFailed" : "notifications.error.loadFailed"]
    );
  }
});

test("shared toast helpers preserve info/error/success styling without opening interactive popups", () => {
  const controller = new BaseController();
  const beforeMessages = toastMessages.length;
  const beforeClasses = toastClasses.length;
  const beforeConfirmations = confirmations.length;
  popupState.dialog = popupState.popover = false;
  for (const kind of ["info", "error", "success"]) originalToastHelpers[kind].call(controller, kind);
  assert.deepEqual(toastMessages.slice(beforeMessages), ["info", "error", "success"]);
  assert.deepEqual(
    toastClasses.slice(beforeClasses),
    ["Info", "Danger", "Success"].map((kind) => ({ selector: ".sapMMessageToast", name: `sapMMessageToast${kind}` }))
  );
  assert.equal(confirmations.length, beforeConfirmations);
  assert.equal(popupState.dialog, false);
  assert.equal(popupState.popover, false);
  for (const name of ["Notifications", "Launchpad"]) {
    const source = readFileSync(new URL(`../webapp/controller/${name}.controller.ts`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /MessageToast\.show|sapMMessageToast/);
  }
});

test("all seven row-selection handlers ignore missing selections, contexts, and bound objects", () => {
  for (const [name, handler] of [
    ["RacesTable", "onItemPress"],
    ["HeatsTable", "onItemPress"],
    ["AthletesTable", "onItemPress"],
    ["ClubsTable", "onItemPress"],
    ["RaceDetails", "onEntriesItemPress"],
    ["AthleteDetails", "onSelectionChange"],
    ["ClubDetails", "onSelectionChange"]
  ]) {
    const controller = new (loadController(name))();
    const calls = [];
    controller.component.getRouter = () => ({ navTo: () => calls.push("navigate") });
    controller.component.getModel = () => {
      calls.push("model access");
      return new JSONModel();
    };
    controller.component.getEventBus = () => ({ publish: () => calls.push("publish") });
    controller.table = {
      indexOfItem: () => {
        calls.push("table selection");
        return 0;
      },
      getItems: () => []
    };
    for (const item of [
      undefined,
      { getBindingContext: () => null },
      { getBindingContext: () => undefined },
      { getBindingContext: () => ({ getObject: () => undefined }) },
      { getBindingContext: () => ({ getObject: () => null }) }
    ]) {
      assert.doesNotThrow(() => controller[handler](controlEvent({ listItem: item })));
      assert.deepEqual(calls, [], `${name} must not alter state without a bound row`);
    }
    if (name.endsWith("Details")) {
      for (const entry of [{}, { heats: [] }]) {
        controller[handler](controlEvent({ listItem: { getBindingContext: () => ({ getObject: () => entry }) } }));
        assert.deepEqual(calls, [], "omitted race/heat links cannot navigate");
      }
    }
  }
});

test("list binding contexts reuse each controller's view-local model constant", () => {
  for (const [file, owner, constant] of [
    ["RacesTable", "RacesTableController", "RACES_MODEL"],
    ["HeatsTable", "HeatsTableController", "HEATS_MODEL"],
    ["AthletesTable", "AthletesTable", "ATHLETES_MODEL"],
    ["ClubsTable", "ClubsTableController", "CLUBS_MODEL"]
  ]) {
    const source = readFileSync(new URL(`../webapp/controller/${file}.controller.ts`, import.meta.url), "utf8");
    assert.match(source, new RegExp(`getBindingContext\\(\\s*${owner}\\.${constant}\\s*\\)`));
    assert.doesNotMatch(source, /getBindingContext\("(?:races|heats|athletes|clubs)"/);
  }
});

test("list selections read bound objects directly and preserve IDs, first/last flags, and navigation targets", () => {
  for (const [name, model, target, route, param] of [
    ["RacesTable", "races", "race", Routes.RaceDetails, "raceId"],
    ["HeatsTable", "heats", "heat", Routes.HeatDetails, "heatId"],
    ["AthletesTable", "athletes", "athlete", Routes.AthleteDetails, "athleteId"],
    ["ClubsTable", "clubs", "club", Routes.ClubDetails, "clubId"]
  ]) {
    for (const [id, index] of [
      [0, 0],
      [47, 1]
    ]) {
      const controller = new (loadController(name))();
      const row = { id, number: "115a" };
      const models = new Map([
        [target, new JSONModel()],
        [`${target}Nav`, new JSONModel()]
      ]);
      const navigations = [];
      controller.component.getModel = (key) => models.get(key);
      controller.component.getRouter = () => ({
        navTo: (route, params) => navigations.push({ route, params: { ...params } })
      });
      controller.component.getEventBus = () => new FakeEventBus();
      controller.navModelName = `${target}Nav`;
      let reads = 0;
      const item = {
        getBindingContext: (name) => {
          assert.equal(name, model);
          return {
            getObject: () => {
              reads++;
              return row;
            },
            getModel: () => {
              throw new Error("Legacy object lookup");
            }
          };
        }
      };
      controller.table = {
        indexOfItem: (selected) => {
          assert.equal(selected, item);
          return index;
        },
        getItems: () => [item, {}]
      };
      controller.onItemPress(controlEvent({ listItem: item }));
      assert.equal(reads, 1);
      assert.deepEqual(navigations, [{ route, params: { [param]: id } }]);
      if (target === "race" || target === "heat") {
        assert.equal(models.get(target).getData(), row);
        assert.deepEqual(
          { ...models.get(`${target}Nav`).getData() },
          { isFirst: index === 0, isLast: index === 1, disabled: false }
        );
      }
    }
  }
});

function mapFixture(render = true) {
  leafletState.maps.length = 0;
  const controller = new (loadController("Map"))();
  controller.component.getActiveRegatta = () => Promise.resolve(new JSONModel({ id: 7 }));
  controller.buildClubPopup = (club) => ({ clubId: club.id });
  controller.onInit();
  const container = {};
  const rendered = (element = container) =>
    controller.onMapAfterRendering({ getSource: () => ({ getDomRef: () => element }) });
  const match = (clubId) =>
    controller.routes.get(clubId === undefined ? Routes.Map : Routes.MapClub)(
      controlEvent({ arguments: clubId === undefined ? {} : { clubId: String(clubId) } })
    );
  if (render) rendered();
  return { controller, container, rendered, match };
}

test('race "Number" sort preserves the default number order and supports descending order', () => {
  const controller = new (loadController("RacesTable"))();
  const races = [
    { id: 10, number: "120" },
    { id: 20, number: "101" },
    { id: 30, number: "115a" }
  ];
  const columns = ["raceNumber", "raceDistance"].map((name) => ({
    getId: () => `racesTable--${name}`,
    setSortIndicator(value) {
      this.indicator = value;
    }
  }));
  let sortedIds;
  let selectedSorter;
  controller.control = {
    getBindingInfo: () => ({ model: "races" }),
    getColumns: () => columns,
    getBinding: () => ({
      sort: ([sorter]) => {
        selectedSorter = sorter;
        sortedIds = [...races]
          .sort((a, b) => {
            const left = a[sorter.sPath];
            const right = b[sorter.sPath];
            const order = left === right ? 0 : left < right ? -1 : 1;
            return sorter.bDescending ? -order : order;
          })
          .map((race) => race.id);
      }
    })
  };
  controller.component.getEventBus = () => undefined;
  controller.initFilterDialog = async () => {};
  controller.onInit();
  assert.equal(selectedSorter.sPath, "number");
  assert.deepEqual(sortedIds, [20, 30, 10]);
  const defaultOrder = sortedIds;

  const fragment = readFileSync(new URL("../webapp/view/RacesSortDialog.fragment.xml", import.meta.url), "utf8");
  const numberItem = fragment.match(/<ViewSettingsItem\b[^>]*text="\{i18n>common\.number\}"[^>]*\/>/)?.[0];
  assert.ok(numberItem, "Number sort item exists");
  assert.match(numberItem, /selected="true"/);
  const key = numberItem.match(/\bkey="([^"]+)"/)?.[1];
  const column = numberItem.match(/\bcust:column="([^"]+)"/)?.[1];
  for (const descending of [false, true]) {
    controller.onSortDialogConfirm({
      getParameters: () => ({
        sortItem: {
          getKey: () => key,
          getCustomData: () => [{ getKey: () => "column", getValue: () => column }]
        },
        sortDescending: descending
      })
    });
    assert.equal(selectedSorter.sPath, "number");
    assert.equal(selectedSorter.bDescending, descending);
    assert.deepEqual(sortedIds, descending ? [...defaultOrder].reverse() : defaultOrder);
    assert.equal(columns[0].indicator, descending ? "Descending" : "Ascending");
    assert.equal(columns[1].indicator, "None");
  }
});

test("map renders fixed regatta locations even when the first club request fails", async () => {
  const { controller, container, match } = mapFixture();
  assert.ok(Array.isArray(controller.participatingClubsModel.getData()));
  const instance = controller.map;
  controller.participatingClubsModel.loadData = () =>
    Promise.reject({ statusCode: 503, statusText: "Synthetic club failure" });
  match();
  await setImmediate();
  assert.equal(controller.map, instance);
  assert.equal(instance.container, container);
  assert.equal(instance.options.layers[1].layers.length, 5);
  assert.equal(instance.fitted.at(-1), controller.regattaBounds);
  assert.equal(controller.clubMarkers.size, 0);
  assert.equal(leafletState.maps.length, 1);
});

test("map route focus treats an empty club ID as absent and preserves the string zero", async () => {
  const { controller } = mapFixture();
  controller.loadModel = async () => {};
  for (const [clubId, expected] of [
    [undefined, undefined],
    ["", undefined],
    ["0", 0],
    ["7", 7],
    ["invalid", undefined]
  ]) {
    controller.onRouteMatched({ getParameters: () => ({ arguments: { clubId } }) });
    assert.equal(controller.selectedClubId, expected);
  }
  controller.onRouteMatched({ getParameters: () => ({}) });
  assert.equal(controller.selectedClubId, undefined);
  await setImmediate();
});

test("map renders fixed locations when active-regatta lookup fails", async () => {
  const { controller, match } = mapFixture();
  controller.component.getActiveRegatta = () => Promise.reject(new Error("Synthetic regatta failure"));
  match();
  await setImmediate();
  assert.ok(controller.map);
  assert.equal(controller.map.options.layers[1].layers.length, 5);
  assert.equal(controller.map.fitted.at(-1), controller.regattaBounds);
});

test("a retry refreshes club markers, bounds, and focus without replacing the map or overlay", async () => {
  const { controller, match } = mapFixture();
  const instance = controller.map;
  const overlay = controller.clubsLayer;
  controller.participatingClubsModel.loadData = () => Promise.reject({ statusText: "Unavailable" });
  match(1);
  await setImmediate();

  let clubs = [{ id: 1, latitude: 49, longitude: 8 }];
  controller.participatingClubsModel.loadData = async (url) => {
    assert.equal(url, "/api/regattas/7/clubs");
    controller.participatingClubsModel.setData(clubs);
  };
  match(1);
  await setImmediate();
  assert.equal(controller.map, instance);
  assert.equal(controller.clubsLayer, overlay);
  assert.equal(overlay.layers.length, 1);
  assert.equal(instance.focused.at(-1).position.lat, 49);
  const oldMarker = controller.clubMarkers.get(1);

  clubs = [
    { id: 1, latitude: 50, longitude: 9 },
    { id: 2, latitude: 0, longitude: 0 }
  ];
  match(2);
  await setImmediate();
  assert.equal(overlay.layers.length, 2);
  assert.notEqual(controller.clubMarkers.get(1), oldMarker);
  assert.equal(controller.clubMarkers.get(1).position.lat, 50);
  assert.equal(instance.focused.at(-1).position.lat, 0);
  assert.equal(instance.focused.at(-1).position.lng, 0);

  clubs = [{ id: 2, latitude: 0, longitude: 0 }];
  match();
  await setImmediate();
  assert.equal(controller.clubMarkers.has(1), false);
  assert.equal(overlay.layers.length, 1);
  assert.equal(instance.fitted.at(-1), controller.clubBounds);
  assert.equal(leafletState.maps.length, 1);
});

test("club data arriving before HTML rendering is used without premature map creation", async () => {
  const { controller, rendered, match } = mapFixture(false);
  controller.participatingClubsModel.loadData = async () => {
    controller.participatingClubsModel.setData([{ id: 1, latitude: 49, longitude: 8 }]);
  };
  match(1);
  await setImmediate();
  assert.equal(leafletState.maps.length, 0);
  assert.equal(controller.map, undefined);
  rendered();
  assert.equal(controller.clubMarkers.size, 1);
  assert.equal(controller.map.focused.at(-1).position.lat, 49);
});

test("backend decimal-string coordinates populate club markers before rendering and on later refresh", async () => {
  for (const renderFirst of [false, true]) {
    const { controller, rendered, match } = mapFixture(renderFirst);
    controller.participatingClubsModel.loadData = async () => {
      controller.participatingClubsModel.setData([
        { id: 1, latitude: "49.412944", longitude: "8.690510" },
        { id: 2, latitude: "0.000000", longitude: "-8.500000" }
      ]);
    };
    match(1);
    await setImmediate();
    if (!renderFirst) rendered();
    assert.equal(controller.clubsLayer.layers.length, 2);
    assert.equal(controller.clubMarkers.get(1).position.lat, 49.412944);
    assert.equal(controller.clubMarkers.get(1).position.lng, 8.69051);
    assert.equal(controller.clubMarkers.get(2).position.lat, 0);
    assert.equal(controller.clubMarkers.get(2).position.lng, -8.5);
    assert.equal(controller.map.focused.at(-1).position.lat, 49.412944);
    match();
    await setImmediate();
    assert.equal(controller.map.fitted.at(-1), controller.clubBounds);
    assert.equal(controller.clubBounds.points[0].lat, 49.412944);
    assert.equal(leafletState.maps.length, 1);
  }
});

test("malformed club responses and invalid coordinates preserve the static map fallback", async () => {
  const { controller, match } = mapFixture();
  let response = { clubs: [] };
  controller.participatingClubsModel.loadData = async () => controller.participatingClubsModel.setData(response);
  match();
  await setImmediate();
  assert.equal(controller.clubsLayer.layers.length, 0);
  assert.equal(controller.map.fitted.at(-1), controller.regattaBounds);
  response = [null, {}, { id: null, latitude: 49, longitude: 8 }];
  for (const invalid of [undefined, null, "", "   ", true, false, [], {}, "invalid", "NaN", "Infinity", Infinity]) {
    response.push({ id: 1, latitude: invalid, longitude: 8 }, { id: 2, latitude: 49, longitude: invalid });
  }
  response.push(
    { id: 3, latitude: 91, longitude: 0 },
    { id: 4, latitude: "-91", longitude: "0" },
    { id: 5, latitude: "49", longitude: "181" },
    { id: 6, latitude: 49, longitude: -181 }
  );
  match();
  await setImmediate();
  assert.equal(controller.clubMarkers.size, 0);
  assert.equal(controller.map.fitted.at(-1), controller.regattaBounds);
});

test("map rerenders preserve the current container or release a replaced one", () => {
  const { controller, rendered } = mapFixture();
  const first = controller.map;
  rendered();
  assert.equal(controller.map, first);
  controller.onAfterShow();
  assert.equal(first.resized, 1);
  rendered({});
  assert.equal(first.removed, 1);
  assert.notEqual(controller.map, first);
  controller.onExit();
  assert.equal(leafletState.maps.at(-1).removed, 1);
  assert.equal(controller.map, undefined);
  assert.equal(controller.routes.has(Routes.Map), false);
  assert.equal(controller.routes.has(Routes.MapClub), false);
  controller.onExit();
  assert.equal(leafletState.maps.at(-1).removed, 1);
});

test("map uses the latest route focus when club loading completes and ignores completion after destruction", async () => {
  const { controller, match } = mapFixture();
  let resolve;
  controller.component.getActiveRegatta = () =>
    new Promise((done) => {
      resolve = done;
    });
  // Share one pending bootstrap lookup as the real component does.
  const pending = controller.component.getActiveRegatta();
  controller.component.getActiveRegatta = () => pending;
  controller.participatingClubsModel.loadData = async () => {
    controller.participatingClubsModel.setData([
      { id: 1, latitude: 49, longitude: 8 },
      { id: 2, latitude: 50, longitude: 9 }
    ]);
  };
  match(1);
  match(2);
  resolve(new JSONModel({ id: 7 }));
  await setImmediate();
  assert.ok(controller.map.focused.every((focus) => focus.position.lat === 50));
  const instance = controller.map;
  let finish;
  controller.participatingClubsModel.loadData = () =>
    new Promise((done) => {
      finish = done;
    });
  match(1);
  await setImmediate();
  controller.onExit();
  controller.view.isDestroyed = () => true;
  finish();
  await setImmediate();
  assert.equal(controller.map, undefined);
  assert.equal(instance.removed, 1);
  assert.equal(leafletState.maps.length, 1);
});

function readBundle(locale) {
  const entries = readFileSync(new URL(`../webapp/i18n/i18n_${locale}.properties`, import.meta.url), "utf8")
    .split(/\r?\n/)
    .flatMap((line) => {
      const match = line.match(/^([^#!\s][^=]*)=(.*)$/);
      const value = match?.[2].replace(
        /\\([\\nrt])/g,
        (_match, escape) => ({ "\\": "\\", n: "\n", r: "\r", t: "\t" })[escape]
      );
      return match ? [[match[1].trim(), value]] : [];
    });
  const texts = new Map(entries);
  assert.equal(texts.size, entries.length, `duplicate translation keys in ${locale}`);
  return {
    texts,
    getText(key, args = []) {
      assert.ok(texts.has(key), `missing ${locale} translation: ${key}`);
      return texts.get(key).replace(/\{(\d+)\}/g, (placeholder, index) => args[Number(index)] ?? placeholder);
    }
  };
}

function loadFormatter(locale = "de") {
  const types = {};
  vm.runInNewContext(
    ts.transpileModule(readFileSync(new URL("../webapp/model/Types.ts", import.meta.url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
    }).outputText,
    { exports: types }
  );
  const module = { exports: {} };
  const { outputText } = ts.transpileModule(
    readFileSync(new URL("../webapp/model/Formatter.ts", import.meta.url), "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }
  );
  vm.runInNewContext(outputText, {
    exports: module.exports,
    module,
    require: (id) => {
      if (id === "./Types") return types;
      if (id === "sap/base/Log") return { warning() {} };
      if (id === "sap/ui/core/library")
        return {
          IndicationColor: Object.fromEntries(
            Array.from({ length: 7 }, (_, index) => [`Indication0${index + 1}`, `Indication0${index + 1}`])
          )
        };
      if (id === "sap/m/library") return { Priority: { None: "None", Low: "Low", Medium: "Medium", High: "High" } };
      throw new Error(`Unmocked formatter dependency: ${id}`);
    }
  });
  const formatter = module.exports.default;
  formatter.init(readBundle(locale));
  return formatter;
}

test("state lookup tables preserve labels, highlights, cancellation, and unknown-value defaults", () => {
  const race = {
    id: 1,
    number: "101",
    shortLabel: "M1x",
    longLabel: "Single",
    comment: "",
    distance: 1500,
    lightweight: false,
    state: 0,
    cancelled: false,
    entriesCount: 1,
    seeded: false,
    groupMode: 0,
    heatsCount: 1
  };
  const heat = { id: 1, number: 1, roundCode: "F", groupValue: 0, state: 0, cancelled: false, round: 64 };
  for (const locale of ["de", "en"]) {
    const formatter = loadFormatter(locale);
    const bundle = readBundle(locale);
    for (const [state, key, color] of [
      [0, "common.scheduled", "Indication05"],
      [1, "common.scheduled", "Indication05"],
      [2, "heat.state.started", "Indication03"],
      [3, "heat.state.started", "Indication03"],
      [4, "common.finished", "Indication04"],
      [5, "heat.state.started", "Indication03"],
      [6, "heat.state.started", "Indication03"]
    ]) {
      assert.equal(formatter.raceStateLabel({ ...race, state }), bundle.getText(key));
      assert.equal(formatter.raceStateHighlight({ ...race, state }), color);
    }
    for (const [state, key, color] of [
      [0, "common.scheduled", undefined],
      [1, "common.seeded", "Indication05"],
      [2, "heat.state.started", "Indication03"],
      [4, "heat.state.official", "Indication04"],
      [5, "heat.state.finished", "Indication06"],
      [6, "heat.state.photoFinish", "Indication07"]
    ]) {
      assert.equal(formatter.heatStateLabel({ ...heat, state }), bundle.getText(key));
      assert.equal(formatter.heatStateHighlight({ ...heat, state }), color);
    }
    // Deliberately malformed runtime values still exercise the existing fallback behavior.
    for (const state of [undefined, 99, "1", "constructor"]) {
      assert.equal(formatter.raceStateLabel({ ...race, state }), bundle.getText("common.scheduled"));
      assert.equal(formatter.raceStateHighlight({ ...race, state }), undefined);
      assert.equal(formatter.heatStateLabel({ ...heat, state }), bundle.getText("common.scheduled"));
      assert.equal(formatter.heatStateHighlight({ ...heat, state }), undefined);
      for (const kind of ["race", "heat"]) {
        const cancelled = { ...(kind === "race" ? race : heat), state, cancelled: true };
        assert.equal(formatter[`${kind}StateLabel`](cancelled), bundle.getText("heat.state.cancelled"));
        assert.equal(formatter[`${kind}StateHighlight`](cancelled), "Indication02");
      }
    }
    assert.equal(formatter.raceStateLabel(undefined), "");
    assert.equal(formatter.heatStateLabel(undefined), undefined);
    assert.equal(formatter.roundLabel("constructor"), undefined);
    assert.equal(formatter.weekdayLabel(7), bundle.getText("weekday.sunday.short"));
  }
  const formatter = loadFormatter();
  for (const [value, expected] of [
    [1, "Low"],
    [2, "Medium"],
    [3, "High"],
    ["2", "None"],
    [99, "None"],
    [undefined, "None"]
  ]) {
    assert.equal(formatter.priority(value), expected);
  }
});

test("statistics and monitoring retain localized group headers and share their row-group accessor", () => {
  for (const [name, titles] of [
    [
      "Statistics",
      ["statistics.heats", "common.entries", "statistics.races", "statistics.medals", "statistics.athletes"]
    ],
    [
      "Monitoring",
      [
        "monitoring.dbConnections.title",
        "monitoring.userPools.title",
        "monitoring.caches.title",
        "monitoring.app.title",
        "monitoring.mem.title",
        "monitoring.cpus.title",
        "monitoring.sys.title"
      ]
    ]
  ]) {
    const controller = new (loadController(name))();
    for (const [index, title] of titles.entries()) {
      assert.equal(controller.getGroupHeader({ key: String(index + 1) }).getTitle(), title);
    }
    for (const group of [undefined, null, { key: "" }, { key: "unknown" }, { key: "constructor" }, { key: 1 }]) {
      assert.equal(controller.getGroupHeader(group).getTitle(), "");
    }
    assert.equal(controller.getGroup({ getProperty: (name) => (name === "group" ? "2" : undefined) }), "2");
  }
});

test("weekday labels follow the selected locale without shifting UTC calendar dates", () => {
  for (const [locale, weekdays] of [
    ["de", ["So", "Mo", "Di", "Mi", "Do", "Fr", "Sa"]],
    ["en", ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]]
  ]) {
    const formatter = loadFormatter(locale);
    weekdays.forEach((weekday, index) => {
      const date = `2026-05-${17 + index}`;
      assert.equal(formatter.dayTimeIsoLabel(`${date}T23:30:00Z`), `${weekday}, 23:30`, locale);
      assert.equal(formatter.weekDayDateLabel(date), `${weekday}, ${17 + index}.05.2026`, locale);
    });
    assert.equal(formatter.dayTimeIsoLabel(undefined), "");
    assert.equal(formatter.weekDayDateLabel(undefined), "");
  }
});

test("crew, boat, and age-group labels localize display words while preserving names and domain codes", () => {
  const club = { id: 1, city: "Heidelberg" };
  const athlete = { id: 1, firstName: "Ada", lastName: "River", year: "2000", gender: "W", club };
  const crew = { id: 1, pos: 1, cox: false, athlete, roundFrom: 0, roundTo: 64 };
  const entry = { id: 1, shortLabel: "M1x", cancelled: false, club };
  for (const [locale, cox, boat, ageClass] of [
    ["de", "St", "Boot", "AK"],
    ["en", "Cox", "Boat", "Age group"]
  ]) {
    const formatter = loadFormatter(locale);
    assert.equal(formatter.crewLabel([{ ...crew, cox: true }]), `${cox}: Ada River (2000)`);
    assert.equal(formatter.crewLabel([{ ...crew, pos: 2 }]), "2: Ada River (2000)");
    assert.equal(formatter.boatLabel(2, { ...entry, groupValue: 4, boatNumber: 2 }), `M1x - ${ageClass} B - ${boat} 2`);
    assert.equal(formatter.boatLabel(0, { ...entry, boatNumber: 2 }), `M1x - ${boat} 2`);
    assert.equal(formatter.boatLabel(0, entry), "M1x");
    assert.equal(formatter.boatLabel(0, undefined), "");
    assert.equal(formatter.crewLabel([]), "");
  }
});

test("group-value labels preserve all A-J codes, localization, and unknown-value behavior", () => {
  const race = {
    id: 1,
    number: "101",
    shortLabel: "M1x",
    longLabel: "Single",
    comment: "",
    distance: 1500,
    lightweight: false,
    state: 0,
    cancelled: false,
    entriesCount: 1,
    seeded: false,
    groupMode: 2,
    heatsCount: 1,
    ageClass: { id: 1, caption: "Masters", abbreviation: "MM", suffix: "", gender: "M", numSubClasses: 1 }
  };
  const heat = { id: 1, number: 1, roundCode: "", groupValue: 0, state: 0, cancelled: false, round: 64, race };
  const entry = { id: 1, shortLabel: "M1x", cancelled: false, club: { id: 1, city: "Heidelberg" } };
  for (const locale of ["de", "en"]) {
    const formatter = loadFormatter(locale);
    const prefix = readBundle(locale).getText("common.ageClassAbbr");
    Array.from("ABCDEFGHIJ").forEach((letter, index) => {
      const groupValue = index * 4;
      assert.equal(formatter.groupValueLabel(groupValue), `${prefix} ${letter}`);
      assert.equal(formatter.boatLabel(2, { ...entry, groupValue }), `M1x - ${prefix} ${letter}`);
      assert.equal(formatter.heatLabel({ ...heat, groupValue }), `${prefix} ${letter}`);
    });
    for (const value of [-1, 1, 5, 37, NaN, Infinity, -Infinity, undefined, null, "4", "A", "toString", {}, []]) {
      assert.equal(formatter.groupValueLabel(value), "", `${locale}: unknown value ${String(value)}`);
    }
  }
});

test("local date and timestamp formatting preserve fixed patterns across locales, timezones, and DST", () => {
  const inputs = [
    "2026-05-22T23:30:00Z",
    "2026-05-23T01:02:03.004+02:00",
    "2024-02-29T00:00:00.007Z",
    "2026-03-29T00:30:00.123Z",
    "2026-03-29T01:30:00.987Z",
    "2026-10-25T00:30:00.001Z",
    "2026-10-25T01:30:00.999Z",
    "2026-05-23",
    "2026-05-23T01:02:03.123456789Z"
  ];
  const expected = {
    UTC: [
      "22.05.2026 23:30:00.000",
      "22.05.2026 23:02:03.004",
      "29.02.2024 00:00:00.007",
      "29.03.2026 00:30:00.123",
      "29.03.2026 01:30:00.987",
      "25.10.2026 00:30:00.001",
      "25.10.2026 01:30:00.999",
      "23.05.2026 00:00:00.000",
      "23.05.2026 01:02:03.123"
    ],
    "Europe/Berlin": [
      "23.05.2026 01:30:00.000",
      "23.05.2026 01:02:03.004",
      "29.02.2024 01:00:00.007",
      "29.03.2026 01:30:00.123",
      "29.03.2026 03:30:00.987",
      "25.10.2026 02:30:00.001",
      "25.10.2026 02:30:00.999",
      "23.05.2026 02:00:00.000",
      "23.05.2026 03:02:03.123"
    ],
    "America/Los_Angeles": [
      "22.05.2026 16:30:00.000",
      "22.05.2026 16:02:03.004",
      "28.02.2024 16:00:00.007",
      "28.03.2026 17:30:00.123",
      "28.03.2026 18:30:00.987",
      "24.10.2026 17:30:00.001",
      "24.10.2026 18:30:00.999",
      "22.05.2026 17:00:00.000",
      "22.05.2026 18:02:03.123"
    ],
    "Pacific/Auckland": [
      "23.05.2026 11:30:00.000",
      "23.05.2026 11:02:03.004",
      "29.02.2024 13:00:00.007",
      "29.03.2026 13:30:00.123",
      "29.03.2026 14:30:00.987",
      "25.10.2026 13:30:00.001",
      "25.10.2026 14:30:00.999",
      "23.05.2026 12:00:00.000",
      "23.05.2026 13:02:03.123"
    ]
  };
  const originalTimezone = process.env.TZ;
  try {
    for (const locale of ["de", "en"]) {
      const formatter = loadFormatter(locale);
      for (const [timezone, timestamps] of Object.entries(expected)) {
        process.env.TZ = timezone;
        inputs.forEach((input, index) => {
          assert.equal(formatter.timestamp(input), timestamps[index], `${locale}/${timezone}: ${input}`);
          assert.equal(formatter.dateTime(input), timestamps[index].slice(0, -7), `${locale}/${timezone}: ${input}`);
        });
      }
    }
  } finally {
    if (originalTimezone === undefined) delete process.env.TZ;
    else process.env.TZ = originalTimezone;
  }
});

test("local date formatters retain empty and invalid-date results", () => {
  const formatter = loadFormatter();
  for (const value of [undefined, null, ""]) {
    assert.equal(formatter.dateTime(value), "");
    assert.equal(formatter.timestamp(value), "");
  }
  assert.equal(formatter.dateTime("not-a-date"), "NaN.NaN.NaN NaN:NaN");
  assert.equal(formatter.timestamp("not-a-date"), "NaN.NaN.NaN NaN:NaN:NaN.NaN");
});

test("map overlays and fixed-location popups use the selected locale", () => {
  for (const locale of ["de", "en"]) {
    const bundle = readBundle(locale);
    const { controller, rendered } = mapFixture(false);
    controller.component.getResourceBundle = () => bundle;
    rendered();
    assert.deepEqual(leafletState.overlayNames, [
      bundle.getText("map.regattaLocations"),
      bundle.getText("map.clubLocations"),
      bundle.getText("map.distance", [250])
    ]);
    const popups = controller.map.options.layers[1].layers.map((marker) => marker.popup.content);
    assert.equal(
      Array.from(popups).join("|"),
      [
        bundle.getText("map.boatArea"),
        bundle.getText("map.regattaOffice"),
        bundle.getText("common.finish"),
        `${bundle.getText("common.start")} 1000m`,
        `${bundle.getText("common.start")} 1500m`
      ].join("|")
    );
  }
});

test("detail navigation tooltips bind localized texts without changing navigation handlers", () => {
  for (const view of ["RaceDetails", "HeatDetails"]) {
    const source = readFileSync(new URL(`../webapp/view/${view}.view.xml`, import.meta.url), "utf8");
    for (const [handler, key] of [
      ["onFirstPress", "common.first"],
      ["onPreviousPress", "common.previous"],
      ["onNextPress", "common.next"],
      ["onLastPress", "common.last"]
    ]) {
      assert.match(source, new RegExp(`press="\\.${handler}"\\s+tooltip="\\{i18n>${key}\\}"`), view);
    }
  }
});

test("club title athletes button follows the map button and opens the current club's athletes", async () => {
  const source = readFileSync(new URL("../webapp/view/ClubDetails.view.xml", import.meta.url), "utf8");
  const actions = source.match(/<f:navigationActions>([\s\S]*?)<\/f:navigationActions>/)?.[1];
  assert.ok(actions);
  const buttons = Array.from(actions.matchAll(/<Button\b(?:[^>"']|"[^"]*"|'[^']*')*\/>/g), (match) => match[0]);
  assert.match(buttons[0], /press="\.onCityPress"/);
  assert.match(buttons[1], /press="\.onAthletesPress"/);
  assert.match(buttons[1], /tooltip="\{i18n>common\.athletes\}"/);
  assert.match(buttons[1], /icon="sap-icon:\/\/group"/);
  assert.match(buttons[1], /type="Transparent"/);

  const controller = new (loadController("ClubDetails"))();
  const navigations = [];
  controller.component.getRouter = () => ({
    navTo: (route, params) => navigations.push({ route, params: { ...params } })
  });
  controller.loadData = async () => [true, true];
  for (const clubId of ["7", "47"]) {
    await controller.onPatternMatched(controlEvent({ arguments: { clubId } }));
    controller.onAthletesPress();
    assert.deepEqual(navigations.at(-1), { route: Routes.ClubAthletes, params: { clubId } });
  }
});

test("notification-dialog labels target their controls and expose the title required state", () => {
  const source = readFileSync(new URL("../webapp/view/Notifications.view.xml", import.meta.url), "utf8");
  const tags = (name) =>
    Array.from(source.matchAll(new RegExp(`<${name}\\b(?:[^>"']|"[^"]*"|'[^']*')*/>`, "g")), (match) => match[0]);
  const labels = tags("Label");
  for (const id of ["titleInput", "textInput", "prioritySelect"]) {
    assert.ok(
      labels.some((label) => label.includes(`labelFor="${id}"`)),
      id
    );
  }
  assert.match(
    labels.find((label) => label.includes('labelFor="titleInput"')),
    /required="true"/
  );
  assert.match(
    tags("Input").find((input) => input.includes('id="titleInput"')),
    /required="true"/
  );
  assert.match(
    tags("CheckBox").find((checkbox) => checkbox.includes('id="visibleCheckBox"')),
    /text="\{i18n>notifications\.dialog\.visible\.label\}"/
  );
});

test("locale bundles have matching keys and placeholders, and every static translation reference resolves", () => {
  const bundles = [readBundle("de"), readBundle("en")];
  assert.deepEqual([...bundles[0].texts.keys()].sort(), [...bundles[1].texts.keys()].sort());
  for (const [key, text] of bundles[0].texts) {
    const placeholders = (value) => Array.from(value.matchAll(/\{\d+\}/g), (match) => match[0]).sort();
    assert.deepEqual(placeholders(text), placeholders(bundles[1].texts.get(key)), key);
  }
  const english = bundles[1];
  assert.equal(english.getText("launchpad.title", ["Test Regatta"]), "Information portal for Test Regatta");
  assert.equal(english.getText("app.title"), "Information portal for the Heidelberg Rowing Regatta");
  assert.equal(english.getText("app.description"), "Information portal for the Heidelberg Rowing Regatta");
  assert.equal(english.getText("common.assignment"), "Assignments");
  assert.equal(english.getText("common.overall"), "Overall");

  const root = new URL("../webapp/", import.meta.url);
  let checked = 0;
  const check = (key) => {
    for (const bundle of bundles) assert.ok(bundle.texts.get(key), `missing translation: ${key}`);
    checked++;
  };
  for (const file of readdirSync(root, { recursive: true }).filter((file) => /\.(ts|xml)$/.test(file))) {
    const text = readFileSync(new URL(file, root), "utf8");
    if (file.endsWith(".xml")) {
      for (const match of text.matchAll(/i18n>([\w.-]+)/g)) check(match[1]);
    } else {
      const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
      const visit = (node) => {
        if (
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === "i18n" &&
          node.arguments[0] &&
          ts.isStringLiteral(node.arguments[0])
        ) {
          check(node.arguments[0].text);
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
  }
  assert.ok(checked > 350);
});

test("schedule weekday and UTC clock remain consistent across browser timezones and DST boundaries", () => {
  const formatter = loadFormatter();
  const original = process.env.TZ;
  try {
    for (const timezone of ["UTC", "Europe/Berlin", "America/Los_Angeles", "Pacific/Auckland"]) {
      process.env.TZ = timezone;
      assert.equal(formatter.dayTimeIsoLabel("2026-05-22T23:30:00Z"), "Fr, 23:30", timezone);
      assert.equal(formatter.dayTimeIsoLabel("2026-05-23T00:30:00Z"), "Sa, 00:30", timezone);
      assert.equal(formatter.dayTimeIsoLabel("2026-05-23T00:30:00+02:00"), "Fr, 22:30", timezone);
      assert.equal(formatter.dayTimeIsoLabel("2026-03-29T00:30:00Z"), "So, 00:30", timezone);
      assert.equal(formatter.dayTimeIsoLabel("2026-03-29T01:30:00Z"), "So, 01:30", timezone);
      assert.equal(formatter.weekDayDateLabel("2026-05-22"), "Fr, 22.05.2026", timezone);
    }
    assert.equal(formatter.dayTimeIsoLabel(undefined), "");
    assert.equal(formatter.weekDayDateLabel(undefined), "");
  } finally {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  }
});

test("UTC schedule formatting does not alter local notification and timekeeping timestamp formats", () => {
  const formatter = loadFormatter();
  const original = process.env.TZ;
  try {
    process.env.TZ = "Europe/Berlin";
    assert.equal(formatter.dateTime("2026-05-22T23:30:00Z"), "23.05.2026 01:30");
    assert.equal(formatter.timestamp("2026-05-22T23:30:00Z"), "23.05.2026 01:30:00.000");
  } finally {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  }
});

test("runAsync handles a rejection once and does not treat false as a rejection", async () => {
  const controller = new BaseController();
  const error = new Error("Synthetic load failure");
  errors.length = 0;
  assert.equal(controller.runAsync(Promise.reject(error), "Load failed"), undefined);
  await setImmediate();
  assert.deepEqual(controller.feedback, [false]);
  assert.equal(errors.length, 1);
  assert.equal(errors[0][1], error);
  controller.runAsync(Promise.resolve(false), "Load failed");
  await setImmediate();
  assert.deepEqual(controller.feedback, [false]);
});

test("late rejections do not notify a destroyed view", async () => {
  const controller = new BaseController();
  controller.view.isDestroyed = () => true;
  controller.runAsync(Promise.reject(new Error("Late failure")), "Load failed");
  await setImmediate();
  assert.deepEqual(controller.feedback, []);
});

test("statistics callbacks return void and clear busy state on refresh failure", async () => {
  const controller = new (loadController("Statistics"))();
  controller.loadStatistics = () => Promise.reject(new Error("Synthetic statistics failure"));
  controller.onInit();
  assert.equal(controller.routes.get(Routes.Statistics)({}), undefined);
  await setImmediate();
  assert.deepEqual(controller.feedback, [false]);
  controller.feedback.length = 0;
  assert.equal(controller.onRefreshButtonPress({}), undefined);
  assert.deepEqual(controller.busy, [true]);
  await setImmediate();
  assert.deepEqual(controller.busy, [true, false]);
  assert.deepEqual(controller.feedback, [false]);
});

test("notifications load on every route match, not directly during initialization", async () => {
  const controller = new (loadController("Notifications"))();
  let loads = 0;
  controller.loadNotifications = () => {
    loads++;
    return Promise.resolve();
  };

  assert.equal(controller.onInit(), undefined);
  assert.equal(loads, 0, "initialization must not load notifications before the route matches");
  assert.ok(controller.models.has("notifications"));
  assert.ok(controller.models.has("dialog"));

  const onMatched = controller.routes.get(Routes.Notifications);
  assert.equal(typeof onMatched, "function");
  assert.equal(onMatched({}), undefined);
  assert.equal(loads, 1, "the first navigation must load notifications");
  await setImmediate();

  assert.equal(onMatched({}), undefined);
  assert.equal(loads, 2, "revisiting the same controller must reload notifications");
  await setImmediate();
  assert.deepEqual(controller.feedback, []);

  assert.equal(controller.onRefresh(), undefined);
  assert.equal(loads, 3, "manual refresh must still load notifications");
});

function launchpadFixture(t) {
  const controller = new (loadController("Launchpad"))();
  const loads = [];
  const delegates = [];
  let identityChecks = 0;
  controller.getIdentity = () => identityChecks++;
  controller.component.getActiveRegatta = () => Promise.resolve(new JSONModel({ id: 7 }));
  controller.notificationsModel.loadData = async (url) => {
    loads.push(url);
  };
  controller.view.addEventDelegate = (delegate, context) => delegates.push({ delegate, context });
  controller.onInit();
  t.after(() => controller.onExit());
  return {
    controller,
    loads,
    identityChecks: () => identityChecks,
    show: () => delegates.forEach(({ delegate, context }) => delegate.onBeforeShow?.call(context)),
    hide: () => delegates.forEach(({ delegate, context }) => delegate.onBeforeHide?.call(context))
  };
}

test("launchpad polls only while visible and reloads immediately on return without duplicate timers", async (t) => {
  const { controller, loads, show, hide, identityChecks } = launchpadFixture(t);
  assert.equal(loads.length, 0, "onInit must not start notification work before the view is shown");
  assert.equal(intervalTimers.size, 0);
  assert.equal(identityChecks(), 1);
  assert.ok(controller.models.has("credentials"));
  assert.ok(controller.models.has("notifications"));
  show();
  await setImmediate();
  const firstTimer = controller.notificationsTimer;
  assert.equal(loads.length, 1);
  assert.equal(intervalTimers.get(firstTimer).delay, 60_000);
  assert.equal(intervalTimers.size, 1);
  show();
  await setImmediate();
  assert.equal(loads.length, 1);
  assert.equal(controller.notificationsTimer, firstTimer);
  intervalTimers.get(firstTimer).callback();
  await setImmediate();
  assert.equal(loads.length, 2);
  hide();
  hide();
  assert.equal(controller.notificationsTimer, undefined);
  assert.equal(intervalTimers.size, 0);
  for (const timer of intervalTimers.values()) timer.callback();
  await setImmediate();
  assert.equal(loads.length, 2, "no polling request can start while the cached launchpad is hidden");
  show();
  await setImmediate();
  assert.equal(loads.length, 3, "a return visit refreshes immediately");
  assert.notEqual(controller.notificationsTimer, firstTimer);
  assert.equal(intervalTimers.size, 1);
  assert.equal(identityChecks(), 1, "visibility changes do not repeat unrelated initialization");
  assert.ok(loads.every((url) => url === "/api/regattas/7/visible_notifications"));
});

test("launchpad hiding cancels only its own timer, not another live controller's timer", async (t) => {
  const first = launchpadFixture(t);
  const second = launchpadFixture(t);
  first.show();
  second.show();
  await setImmediate();
  assert.equal(intervalTimers.size, 2);
  first.hide();
  assert.equal(intervalTimers.size, 1);
  intervalTimers.get(second.controller.notificationsTimer).callback();
  await setImmediate();
  assert.equal(first.loads.length, 1);
  assert.equal(second.loads.length, 2);
});

test("launchpad polling recovers after a loading failure without scheduling another timer", async (t) => {
  const { controller, loads, show, hide } = launchpadFixture(t);
  const before = errors.length;
  controller.component.getActiveRegatta = () => Promise.reject(new Error("Synthetic regatta failure"));
  show();
  await setImmediate();
  const timer = controller.notificationsTimer;
  assert.equal(loads.length, 0);
  assert.equal(errors.length, before + 1);
  assert.equal(intervalTimers.size, 1);
  controller.component.getActiveRegatta = () => Promise.resolve(new JSONModel({ id: 7 }));
  intervalTimers.get(timer).callback();
  await setImmediate();
  assert.equal(loads.length, 1);
  assert.equal(controller.notificationsTimer, timer);
  hide();
  show();
  await setImmediate();
  assert.equal(loads.length, 2);
  assert.equal(intervalTimers.size, 1);
});

test("launchpad destruction cancels polling and retains implemented base cleanup", async (t) => {
  const { controller, show } = launchpadFixture(t);
  show();
  await setImmediate();
  const original = BaseController.prototype.onExit;
  let baseCalls = 0;
  BaseController.prototype.onExit = function () {
    assert.equal(this.notificationsTimer, undefined);
    assert.equal(intervalTimers.size, 0);
    baseCalls++;
  };
  try {
    controller.onExit();
    assert.equal(baseCalls, 1);
    assert.equal(intervalTimers.size, 0);
  } finally {
    if (original === undefined) delete BaseController.prototype.onExit;
    else BaseController.prototype.onExit = original;
  }
  assert.equal(controller.onExit(), undefined, "cleanup remains safe without an abstract base hook");
});

test("dismissed launchpad notifications are destroyed before acknowledgement, and successful reads still reload", async (t) => {
  const { controller, loads } = launchpadFixture(t);
  const registry = new Map();
  const items = [];
  const parent = {
    removeItem(item) {
      items.splice(items.indexOf(item), 1);
    }
  };
  for (const id of [1, 7, 0]) {
    const item = {
      destroyed: false,
      getCounter() {
        assert.equal(this.destroyed, false, "the ID must be read before destroying the item");
        return id;
      },
      getParent: () => parent,
      destroy() {
        assert.equal(items.includes(this), false, "remove the item from its owning aggregation first");
        this.destroyed = true;
        registry.delete(id);
      }
    };
    items.push(item);
    registry.set(id, item);
  }
  const before = ajaxRequests.length;
  for (const item of [...items]) {
    controller.onNotificationClose({ getSource: () => item });
    assert.equal(item.destroyed, true);
    assert.equal(ajaxRequests.at(-1).type, "POST");
  }
  assert.equal(items.length, 0);
  assert.equal(registry.size, 0);
  const requests = ajaxRequests.slice(before);
  assert.deepEqual(
    requests.map((request) => request.url),
    ["/api/notifications/1/read", "/api/notifications/7/read", "/api/notifications/0/read"]
  );
  assert.equal(loads.length, 0, "removal itself does not perform an unrelated reload");
  requests.forEach((request) => request.success());
  await setImmediate();
  assert.equal(loads.length, 3, "the existing acknowledgement-success reload behavior is retained");
});

function notificationDialogFixture() {
  const controller = new (loadController("Notifications"))();
  const writes = [];
  let opens = 0;
  let closes = 0;
  controller.control.open = () => opens++;
  controller.control.close = () => closes++;
  controller.createNotification = async (data) => {
    writes.push({ kind: "create", data: { ...data } });
  };
  controller.updateNotification = async (id, data) => {
    writes.push({ kind: "update", id, data: { ...data } });
  };
  controller.onInit();
  return { controller, writes, opens: () => opens, closes: () => closes };
}

test("notification dialog mode follows only its optional ID, including zero, and Add resets it after Edit/Cancel", async () => {
  const { controller, writes, opens, closes } = notificationDialogFixture();
  controller.onAddNotification();
  assert.equal(controller.currentNotificationId, undefined);
  assert.deepEqual({ ...controller.dialogModel.getData() }, { title: "", text: "", priority: 0, visible: true });
  controller.dialogModel.setData({ ...controller.dialogModel.getData(), title: "New" });
  controller.onSaveNotification();
  await setImmediate();
  assert.equal(writes[0].kind, "create");
  for (const id of [7, 0, -1]) {
    const original = { id, title: "Existing", text: "Body", priority: "2", visible: false };
    controller.onEditNotification({
      getSource: () => ({ getBindingContext: () => ({ getObject: () => original }) })
    });
    assert.equal(controller.currentNotificationId, id);
    assert.notEqual(controller.dialogModel.getData(), original, "editing retains its separate form model");
    assert.deepEqual(
      { ...controller.dialogModel.getData() },
      { title: "Existing", text: "Body", priority: 2, visible: false }
    );
    controller.onSaveNotification();
    await setImmediate();
    assert.equal(writes.at(-1).kind, "update");
    assert.equal(writes.at(-1).id, id, "a set numeric ID selects update, even if it is zero");
  }
  controller.onCancelDialog();
  assert.equal(closes(), 1);
  controller.onAddNotification();
  controller.dialogModel.setData({ ...controller.dialogModel.getData(), title: "After cancel" });
  controller.onSaveNotification();
  await setImmediate();
  assert.equal(writes.at(-1).kind, "create", "Add must not update the previously edited record");
  assert.equal(controller.currentNotificationId, undefined);
  assert.equal(Object.hasOwn(controller, "isEditMode"), false);
  assert.equal(opens(), 5);
});

test("notification title validation remains effective in both Add and Edit modes", () => {
  const { controller, writes } = notificationDialogFixture();
  controller.onAddNotification();
  for (const title of [undefined, null, "", "   ", "\t\n"]) {
    controller.dialogModel.setData({ ...controller.dialogModel.getData(), title });
    controller.onSaveNotification();
  }
  controller.onEditNotification({
    getSource: () => ({ getBindingContext: () => ({ getObject: () => ({ id: 7, title: "   ", priority: 0 }) }) })
  });
  controller.onSaveNotification();
  assert.equal(writes.length, 0);
  assert.equal(controller.currentNotificationId, 7, "validation does not discard edit identity");
});

test("notification text payloads distinguish omitted, null, empty, and nonempty strings", () => {
  const controller = new (loadController("Notifications"))();
  const fields = { title: "Update", priority: "2", visible: true };
  for (const text of [undefined, null, "", "Body"]) {
    const payload = controller.notificationPayload({ ...fields, text });
    assert.equal(Object.hasOwn(payload, "text"), text !== undefined);
    assert.equal(payload.text, text);
  }
});

test("typed notification writes preserve numeric/string priorities, nullable text, and visibility-only payloads", async () => {
  const controller = new (loadController("Notifications"))();
  controller.component.getActiveRegatta = () => Promise.resolve(new JSONModel({ id: 7 }));
  let reloads = 0;
  let closes = 0;
  controller.loadNotifications = async () => {
    reloads++;
  };
  controller.closeDialog = () => {
    closes++;
  };
  const beforeClasses = toastClasses.length;
  const creating = controller.createNotification({ title: "Create", text: null, priority: 2, visible: false });
  await setImmediate();
  const create = ajaxRequests.at(-1);
  assert.equal(create.type, "POST");
  assert.equal(create.url, "/api/regattas/7/notifications");
  assert.deepEqual(JSON.parse(create.data), { title: "Create", text: null, priority: 2, visible: false });
  assert.equal(closes, 0);
  create.success();
  await creating;
  assert.equal(closes, 1);
  const updating = controller.updateNotification(9, { title: "Update", priority: "3", visible: true });
  const update = ajaxRequests.at(-1);
  assert.equal(update.type, "PUT");
  assert.equal(update.url, "/api/notifications/9");
  assert.deepEqual(JSON.parse(update.data), { title: "Update", priority: 3, visible: true });
  update.success();
  await updating;
  assert.equal(closes, 2);
  const changingVisibility = controller.updateNotificationVisibility(9, false);
  const visibility = ajaxRequests.at(-1);
  assert.deepEqual(JSON.parse(visibility.data), { visible: false });
  visibility.success();
  await changingVisibility;
  assert.equal(closes, 2, "visibility updates do not close a dialog");
  assert.equal(reloads, 3);
  assert.deepEqual(
    toastClasses.slice(beforeClasses).map(({ name }) => name),
    ["sapMMessageToastSuccess", "sapMMessageToastSuccess", "sapMMessageToastSuccess"]
  );
  const failing = controller.updateNotification(9, { title: "Failed", priority: 0, visible: true });
  ajaxRequests.at(-1).error(new Error("Rejected update"));
  await failing;
  assert.equal(controller.errorToasts.at(-1), "notifications.error.updateFailed");
  assert.equal(closes, 2);
  assert.equal(reloads, 3);
});

test("notification Save awaits completion, ignores duplicate presses, and recovers after failure", async () => {
  const controller = new (loadController("Notifications"))();
  controller.component.getActiveRegatta = async () => new JSONModel({ id: 7 });
  controller.loadNotifications = async () => {};
  let closes = 0;
  controller.closeDialog = () => closes++;
  const draft = { title: "Pending", text: null, priority: "2", visible: true };
  controller.dialogModel.setData(draft);
  const before = ajaxRequests.length;
  controller.onSaveNotification();
  controller.onSaveNotification();
  await setImmediate();
  assert.equal(ajaxRequests.length, before + 1);
  assert.equal(controller.saving, true);
  assert.equal(closes, 0);
  ajaxRequests.at(-1).error(new Error("Rejected creation"));
  await setImmediate();
  assert.equal(controller.saving, false);
  assert.equal(controller.dialogModel.getData(), draft);
  assert.equal(controller.errorToasts.at(-1), "notifications.error.createFailed");
  controller.onSaveNotification();
  controller.onSaveNotification();
  await setImmediate();
  assert.equal(ajaxRequests.length, before + 2);
  ajaxRequests.at(-1).success();
  await setImmediate();
  assert.equal(controller.saving, false);
  assert.equal(closes, 1);
});

test("visibility failure reconciles the list and deletion retains confirmation and body-free requests", async () => {
  const controller = new (loadController("Notifications"))();
  let reloads = 0;
  controller.loadNotifications = async () => {
    reloads++;
  };
  controller.closeDialog = () => assert.fail("These mutations must not close the edit dialog");
  const visibility = controller.updateNotificationVisibility(7, false);
  ajaxRequests.at(-1).error(new Error("Rejected visibility"));
  await visibility;
  assert.equal(reloads, 1);
  assert.equal(controller.errorToasts.at(-1), "notifications.error.visibilityFailed");
  const event = controlEvent({}, { getBindingContext: () => ({ getObject: () => ({ id: 7 }) }) });
  controller.onDeleteNotification(event);
  const before = ajaxRequests.length;
  confirmations.at(-1).onClose("CANCEL");
  assert.equal(ajaxRequests.length, before);
  controller.onDeleteNotification(event);
  confirmations.at(-1).onClose("OK");
  const request = ajaxRequests.at(-1);
  assert.equal(request.type, "DELETE");
  assert.equal(request.url, "/api/notifications/7");
  assert.equal(request.data, undefined);
  assert.equal(request.contentType, undefined);
  request.success();
  await setImmediate();
  assert.equal(reloads, 2);
});

test("athlete details initializes without the unused table lookup and retains club navigation", () => {
  const controller = new (loadController("AthleteDetails"))();
  controller.view.byId = () => {
    throw new Error("AthleteDetails must not look up an unused table");
  };
  const navigations = [];
  const router = controller.component.getRouter();
  router.navTo = (name, parameters) => navigations.push({ name, parameters });
  controller.component.getRouter = () => router;
  controller.onInit();
  assert.ok(controller.models.has("athlete"));
  assert.ok(controller.models.has("entries"));
  assert.ok(controller.routes.has(Routes.AthleteDetails));
  assert.equal("table" in controller, false);
  controller.models.get("athlete").getProperty = () => 7;
  controller.onClubPress();
  assert.equal(navigations[0].name, Routes.ClubDetails);
  assert.equal(navigations[0].parameters.clubId, 7);
});

test("timekeeping uses BaseController directly without navigation subscriptions or client growing resets", () => {
  const Timekeeping = loadController("Timekeeping");
  assert.equal(Object.getPrototypeOf(Timekeeping.prototype), BaseController.prototype);
  const controller = new Timekeeping();
  const bus = new FakeEventBus();
  controller.component.getEventBus = () => bus;
  const router = controller.component.getRouter();
  const navigations = [];
  router.navTo = (name) => navigations.push(name);
  controller.component.getRouter = () => router;
  const thresholds = [];
  controller.control.setGrowingThreshold = (threshold) => thresholds.push(threshold);
  controller.control.attachBrowserEvent = () => {};
  controller.onInit();
  assert.equal(bus.subscriptions.length, 0);
  assert.equal(controller.table, controller.control, "the timestrip table reference is cached during initialization");
  assert.equal(controller.onSelectionChange, undefined);
  assert.equal(controller.onItemChanged, undefined);
  bus.publish("timestamp", "next", {});
  assert.equal(navigations.length, 0);
  controller.byId = () => {
    throw new Error("Back navigation must use the cached table reference");
  };
  controller.onNavBack();
  assert.deepEqual(navigations, [Routes.StartPage]);
  assert.deepEqual(thresholds, []);
  for (const fragment of ["TimekeepingTimestrip", "TimekeepingAquarius"]) {
    const source = readFileSync(new URL(`../webapp/view/${fragment}.fragment.xml`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /onSelectionChange/);
  }
});

function timekeepingFixture({ storage = new FakeSessionStorage(), regattaId = 7, regattaPromise } = {}) {
  browserSessionStorage = storage;
  popupState.dialog = popupState.popover = popupState.toast = false;
  const controller = new (loadController("Timekeeping"))();
  const root = new FakeElement("div", {}, fakeBody);
  let scrollHandlers = [];
  const scroller = {
    attachBrowserEvent: (type, handler, listener) => {
      assert.equal(type, "scroll");
      scrollHandlers.push({ handler, listener });
    },
    detachBrowserEvent: (type, handler, listener) => {
      assert.equal(type, "scroll");
      scrollHandlers = scrollHandlers.filter((entry) => entry.handler !== handler || entry.listener !== listener);
    },
    scrollTo: (_x, y) => {
      root.scrollTop = y;
    }
  };
  controller.byId = (id) => (id === "timestripScroll" ? scroller : controller.control);
  controller.component.getModel = (name) =>
    name === ModelNames.Regatta ? new JSONModel(regattaId === null ? {} : { id: regattaId }) : undefined;
  controller.component.getActiveRegatta = () => regattaPromise ?? Promise.resolve(new JSONModel({ id: regattaId }));
  const icons = [];
  controller.control.setIcon = (icon) => icons.push(icon);
  controller.control.getSelectedItem = () => null;
  controller.onInit();
  controller.view.getDomRef = () => root;
  controller.control.getBinding = () => undefined;
  controller.control.getGrowingThreshold = () => 30;
  for (const name of ["timestrip", "aquariusHeats", "heats"]) controller.models.get(name).setData([]);
  controller.routes.get(Routes.Timekeeping)({});
  const scroll = (y) => {
    root.scrollTop = y;
    for (const { handler, listener } of scrollHandlers) handler.call(listener, { currentTarget: root });
  };
  return { controller, icons, root, storage, scroll };
}

test("timekeeping reconnect invalidates and detaches the previous socket before closing it", () => {
  const { controller } = timekeepingFixture();
  const previous = controller.socket;
  const close = previous.close.bind(previous);
  previous.close = () => {
    assert.equal(controller.socket, undefined, "invalidate ownership before close can dispatch any events");
    for (const handler of ["onopen", "onclose", "onmessage", "onerror"]) assert.equal(previous[handler], null);
    close();
  };
  controller.onStatusButtonPress();
  assert.notEqual(controller.socket, previous);
  assert.equal(previous.closeCalls, 1);
});

test("queued old timekeeping callbacks cannot affect the replacement connection", () => {
  const { controller, icons } = timekeepingFixture();
  const previous = controller.socket;
  const queued = { open: previous.onopen, close: previous.onclose, message: previous.onmessage };
  controller.onStatusButtonPress();
  const current = controller.socket;
  current.readyState = FakeWebSocket.OPEN;
  current.onopen({});
  const currentData = [{ time: "current" }];
  controller.models.get("timestrip").setData(currentData);
  const sent = current.sent.length;
  const iconUpdates = icons.length;

  queued.open({});
  queued.close({});
  queued.message({ data: JSON.stringify({ Timestamp: { timestamp: { ...storedTimestamp, time: "obsolete" } } }) });
  assert.doesNotThrow(() => queued.message({ data: "obsolete malformed JSON" }));

  assert.equal(controller.socket, current);
  assert.equal(controller.models.get("timestrip").getData(), currentData);
  assert.equal(current.sent.length, sent, "an old open callback must not send another request on the new socket");
  assert.equal(icons.length, iconUpdates);
  assert.equal(icons.at(-1), "sap-icon://connected");
  assert.equal(controller.models.get("timestripPage").getProperty("/connected"), true);
});

test("hiding timekeeping closes its socket and makes previously queued callbacks harmless", () => {
  const { controller, icons } = timekeepingFixture();
  const socket = controller.socket;
  const queued = { open: socket.onopen, close: socket.onclose, message: socket.onmessage };
  const currentData = controller.models.get("timestrip").getData();
  controller.onBeforeHide();
  const iconUpdates = icons.length;
  assert.equal(controller.socket, undefined);
  assert.equal(socket.closeCalls, 1);
  queued.open({});
  queued.close({});
  queued.message({ data: JSON.stringify({ Timestamp: { timestamp: { ...storedTimestamp, time: "obsolete" } } }) });
  assert.equal(controller.models.get("timestrip").getData(), currentData);
  assert.equal(icons.length, iconUpdates);
  controller.disconnect();
  assert.equal(socket.closeCalls, 1, "disconnect must be idempotent");
});

test("destroying timekeeping closes its socket without requiring an abstract base onExit hook", () => {
  const { controller } = timekeepingFixture();
  const socket = controller.socket;
  assert.equal(controller.onExit(), undefined);
  assert.equal(controller.socket, undefined);
  assert.equal(socket.closeCalls, 1);
  for (const handler of ["onopen", "onclose", "onmessage", "onerror"]) assert.equal(socket[handler], null);
});

test("timekeeping destruction retains implemented BaseController cleanup after releasing its own resources", () => {
  const { controller } = timekeepingFixture();
  const socket = controller.socket;
  controller.onBeforeShow();
  const original = BaseController.prototype.onExit;
  let baseCalls = 0;
  BaseController.prototype.onExit = function () {
    assert.equal(this.socket, undefined);
    assert.equal(this.captureKeysDown.size, 0);
    baseCalls++;
  };
  try {
    controller.onExit();
    assert.equal(baseCalls, 1);
    assert.equal(socket.closeCalls, 1);
    assert.equal(browserListeners.get("keydown").has(controller.keyListener), false);
    assert.equal(browserListeners.get("keyup").has(controller.keyUpListener), false);
  } finally {
    if (original === undefined) delete BaseController.prototype.onExit;
    else BaseController.prototype.onExit = original;
  }
});

test("the active timekeeping socket still requests and updates data normally", () => {
  const { controller, icons } = timekeepingFixture();
  const socket = controller.socket;
  assert.equal(socket.url, "wss://test.invalid/api/timekeeping");
  socket.readyState = FakeWebSocket.OPEN;
  socket.onopen({});
  assert.deepEqual(socket.sent, [{ GetTimestripPage: { before: null, request_id: 1 } }]);
  assert.equal(icons.at(-1), "sap-icon://connected");

  respondTimestripPage(controller, [{ ...storedTimestamp, time: "existing" }]);
  socket.onmessage({ data: JSON.stringify({ Timestamp: { timestamp: { time: "added" } } }) });
  assert.deepEqual(
    Array.from(controller.models.get("timestrip").getData(), (timestamp) => timestamp.time),
    ["added", "existing"]
  );
  socket.onmessage({ data: JSON.stringify({ AquariusHeats: { heats: [{ id: 7 }] } }) });
  assert.equal(controller.models.get("aquariusHeats").getData()[0].id, 7);
  socket.onmessage({ data: JSON.stringify({ HeatsReadyToStart: { heats: [{ id: 8 }] } }) });
  assert.equal(controller.models.get("heats").getData()[0].id, 8);
  socket.onmessage({ data: JSON.stringify({ HeatsStarted: { heats: [{ id: 9 }] } }) });
  assert.equal(controller.models.get("startedHeats").getData()[0].id, 9);
  assert.equal(controller.models.get("heats").getData()[0].id, 8);

  socket.readyState = FakeWebSocket.CLOSED;
  socket.onclose({});
  assert.equal(controller.socket, undefined);
  assert.equal(icons.at(-1), "sap-icon://disconnected");
});

const storedTimestamp = {
  time: "2026-05-23T10:00:00Z",
  split: "Start",
  heat_nr: 7,
  bib: 12,
  persisted: true
};

function connectedTimekeepingFixture() {
  const fixture = timekeepingFixture();
  const { controller } = fixture;
  controller.socket.readyState = FakeWebSocket.OPEN;
  controller.socket.onopen({});
  respondTimestripPage(controller, [{ ...storedTimestamp }]);
  controller.socket.sent.length = 0;
  controller.models.get("timestrip").setData([{ ...storedTimestamp }]);
  return fixture;
}

test("timekeeping refresh connection state follows the WebSocket independently of Aquarius", () => {
  const { controller } = timekeepingFixture();
  const page = () => controller.models.get("timestripPage").getData();
  const socket = controller.socket;
  assert.equal(page().connected, false, "refresh stays disabled while the socket is connecting");
  socket.readyState = FakeWebSocket.OPEN;
  socket.onopen({});
  assert.equal(page().connected, true);
  assert.equal(page().busy, true, "the initial page request still disables refresh");
  respondTimestripPage(controller, [{ ...storedTimestamp }]);
  assert.equal(page().connected, true);
  assert.equal(page().busy, false);
  socket.onmessage({ data: JSON.stringify({ AquariusConnectionStatus: { connected: false } }) });
  assert.equal(page().connected, true, "Aquarius disconnection must not disable a WebSocket-backed refresh");
  controller.onRefreshButtonPress({});
  assert.equal(page().connected, true);
  assert.equal(page().busy, true);
  respondTimestripPage(controller, [{ ...storedTimestamp }]);
  assert.equal(page().connected, true);
  assert.equal(page().busy, false);
});

test("timekeeping refresh connection state resets on socket loss, reconnect, hide, and destruction", () => {
  for (const action of ["close", "reconnect", "hide", "exit"]) {
    const { controller } = connectedTimekeepingFixture();
    const socket = controller.socket;
    const queuedOpen = socket.onopen;
    const page = () => controller.models.get("timestripPage").getData();
    assert.equal(page().connected, true);
    if (action === "close") {
      socket.readyState = FakeWebSocket.CLOSED;
      socket.onclose({});
    } else if (action === "reconnect") {
      controller.onStatusButtonPress();
    } else if (action === "hide") {
      controller.onBeforeHide();
    } else {
      controller.onExit();
    }
    assert.equal(page().connected, false, action);
    assert.equal(page().busy, false, action);
    queuedOpen({});
    assert.equal(page().connected, false, "an obsolete open callback must not re-enable refresh");
  }
});

function heatSubmissionFixture() {
  const fixture = connectedTimekeepingFixture();
  const { controller } = fixture;
  controller.models.get("aquariusStatus").setData({ connected: true });
  controller.table.getSelectedItem = () => ({ getBindingContext: () => ({ getObject: () => storedTimestamp }) });
  controller.onTimestripSelectionChange({});
  return fixture;
}

test("heat submission selection state follows selecting, clearing and list updates without resetting busy state", () => {
  const { controller } = connectedTimekeepingFixture();
  const model = controller.models.get("heatSend");
  assert.equal(model.getProperty("/hasSelection"), false);
  controller.table.getSelectedItem = () => ({ getBindingContext: () => ({ getObject: () => storedTimestamp }) });
  controller.onTimestripSelectionChange({});
  assert.equal(model.getProperty("/hasSelection"), true);

  model.setProperty("/busy", true);
  controller.table.getSelectedItem = () => null;
  controller.onTimestripSelectionChange({});
  assert.equal(model.getProperty("/hasSelection"), false);
  assert.equal(model.getProperty("/busy"), true);

  controller.table.getSelectedItem = () => ({ getBindingContext: () => ({ getObject: () => storedTimestamp }) });
  controller.onTimestripSelectionChange({});
  controller.resetHeatSend();
  assert.equal(model.getProperty("/hasSelection"), true, "submission cleanup preserves selection");
  assert.equal(model.getProperty("/busy"), false);

  controller.replaceTimestrip([storedTimestamp]);
  assert.equal(model.getProperty("/hasSelection"), true, "unchanged rows preserve selection");

  controller.replaceTimestrip([]);
  assert.equal(model.getProperty("/hasSelection"), false, "row replacement disables send before rendering");
  controller.table.getSelectedItem = () => null;
  controller.onTimestripSelectionChange({});
  assert.equal(model.getProperty("/hasSelection"), false);
});

test("heat submission requires confirmation and sends only the heat number, never the displayed page", () => {
  for (const action of ["OK", "CANCEL"]) {
    const { controller } = heatSubmissionFixture();
    const rows = controller.models.get("timestrip").getData();
    const before = confirmations.length;
    controller.onSendHeat({});
    controller.onSendHeat({});
    assert.equal(confirmations.length, before + 1, "only one confirmation may be open");
    assert.equal(confirmations.at(-1).title, "timekeeping.sendHeat.title");
    assert.equal(confirmations.at(-1).initialFocus, "CANCEL");
    assert.deepEqual(controller.socket.sent, []);
    popupState.dialog = false;
    confirmations.at(-1).onClose(action);
    assert.deepEqual(controller.socket.sent, action === "OK" ? [{ SendHeat: { heat_nr: 7 } }] : []);
    assert.equal(controller.models.get("heatSend").getProperty("/busy"), action === "OK");
    assert.equal(controller.models.get("timestrip").getData(), rows);
    assert.deepEqual(controller.infoToasts, [], "writing the WebSocket command is not Aquarius success");
    controller.onSendHeat({});
    if (action === "OK") assert.equal(confirmations.length, before + 1, "pending submission blocks another send");
  }
});

test("heat submission rejects missing or unsaved selections and disconnected Aquarius", () => {
  for (const row of [undefined, { ...storedTimestamp, persisted: false }, { ...storedTimestamp, heat_nr: null }]) {
    const { controller } = heatSubmissionFixture();
    controller.table.getSelectedItem = () => ({ getBindingContext: () => ({ getObject: () => row }) });
    const before = confirmations.length;
    controller.onSendHeat({});
    assert.equal(confirmations.length, before);
    assert.deepEqual(controller.socket.sent, []);
    assert.deepEqual(controller.errorToasts, ["timekeeping.sendHeat.selectHeat"]);
  }
  const { controller } = heatSubmissionFixture();
  controller.models.get("aquariusStatus").setData({ connected: false });
  controller.onSendHeat({});
  assert.deepEqual(controller.socket.sent, []);
  assert.deepEqual(controller.errorToasts, ["timekeeping.aquarius.disconnected"]);
});

test("heat submission outcomes are correlated, release busy state and leave saved timestamps untouched", () => {
  for (const kind of ["HeatSent", "HeatSendError"]) {
    const { controller } = heatSubmissionFixture();
    const rows = controller.models.get("timestrip").getData();
    controller.onSendHeat({});
    popupState.dialog = false;
    confirmations.at(-1).onClose("OK");
    const result = {
      heat_nr: 8,
      timestamps_sent: 1,
      ...(kind === "HeatSendError" ? { error: "WriteFailed" } : {})
    };
    controller.socket.onmessage({ data: JSON.stringify({ [kind]: result }) });
    assert.equal(controller.models.get("heatSend").getProperty("/busy"), true, "ignore another heat's outcome");
    result.heat_nr = 7;
    controller.socket.onmessage({ data: JSON.stringify({ [kind]: result }) });
    assert.equal(controller.models.get("heatSend").getProperty("/busy"), false);
    assert.equal(controller.sendingHeat, undefined);
    assert.deepEqual(controller.infoToasts, kind === "HeatSent" ? ["timekeeping.sendHeat.sent"] : []);
    assert.deepEqual(
      controller.errorToasts,
      kind === "HeatSendError" ? ["timekeeping.sendHeat.error.WriteFailed"] : []
    );
    assert.equal(controller.models.get("timestrip").getData(), rows);
    assert.deepEqual(controller.socket.sent, [{ SendHeat: { heat_nr: 7 } }], "errors never trigger a retry");
  }
});

test("unknown heat outcomes remain unknown and duplicate-in-progress errors do not release the active send", () => {
  const { controller } = heatSubmissionFixture();
  controller.onSendHeat({});
  popupState.dialog = false;
  confirmations.at(-1).onClose("OK");
  const socket = controller.socket;
  socket.onmessage({
    data: JSON.stringify({ HeatSendError: { heat_nr: 7, timestamps_sent: 0, error: "InProgress" } })
  });
  assert.equal(controller.models.get("heatSend").getProperty("/busy"), true);
  const translations = [];
  controller.component.getResourceBundle = () => ({
    getText: (key, args) => {
      translations.push({ key, args });
      return key;
    }
  });
  socket.onmessage({
    data: JSON.stringify({ HeatSendError: { heat_nr: 7, timestamps_sent: null, error: "UnknownOutcome" } })
  });
  assert.equal(controller.models.get("heatSend").getProperty("/busy"), false);
  assert.deepEqual(Array.from(translations[0].args), ["7", ""], "an unknown write count must not become zero");
  assert.deepEqual(controller.errorToasts, [
    "timekeeping.sendHeat.error.InProgress",
    "timekeeping.sendHeat.error.UnknownOutcome"
  ]);
  assert.equal(socket.sent.length, 1, "no error automatically resends a heat");
});

test("lost submission replies report uncertainty and reconnect never replays the heat", () => {
  for (const close of ["remote", "reconnect", "hide"]) {
    const { controller } = heatSubmissionFixture();
    controller.onSendHeat({});
    popupState.dialog = false;
    confirmations.at(-1).onClose("OK");
    const oldSocket = controller.socket;
    const oldReply = oldSocket.onmessage;
    if (close === "remote") oldSocket.onclose({});
    if (close === "reconnect") controller.onStatusButtonPress();
    if (close === "hide") controller.onBeforeHide();
    assert.deepEqual(controller.errorToasts, ["timekeeping.sendHeat.connectionLost"]);
    assert.equal(controller.models.get("heatSend").getProperty("/busy"), false);
    if (!controller.socket) controller.onStatusButtonPress();
    controller.socket.readyState = FakeWebSocket.OPEN;
    controller.socket.onopen({});
    oldReply({ data: JSON.stringify({ HeatSent: { heat_nr: 7, timestamps_sent: 3 } }) });
    assert.deepEqual(controller.infoToasts, []);
    assert.deepEqual(controller.socket.sent, [{ GetTimestripPage: { before: null, request_id: 2 } }]);
  }
});

test("obsolete heat confirmation and failed socket writes cannot start a submission", () => {
  const { controller } = heatSubmissionFixture();
  controller.onSendHeat({});
  const confirmation = confirmations.at(-1);
  controller.onStatusButtonPress();
  popupState.dialog = false;
  confirmation.onClose("OK");
  assert.deepEqual(controller.socket.sent, []);
  assert.equal(controller.models.get("heatSend").getProperty("/busy"), false);

  const fixture = heatSubmissionFixture();
  fixture.controller.onSendHeat({});
  fixture.controller.socket.send = () => {
    throw new Error("Synthetic heat submission failure");
  };
  popupState.dialog = false;
  confirmations.at(-1).onClose("OK");
  assert.equal(fixture.controller.models.get("heatSend").getProperty("/busy"), false);
  assert.deepEqual(fixture.controller.errorToasts, ["timekeeping.sendFailed"]);
});

test("the heat submission toolbar binds selection/connection/busy state and has concise warnings", () => {
  const fragment = readFileSync(new URL("../webapp/view/TimekeepingTimestrip.fragment.xml", import.meta.url), "utf8");
  const button = fragment.match(/<Button\b[\s\S]*?\/>/g)?.find((entry) => entry.includes('press=".onSendHeat"'));
  assert.ok(button);
  assert.match(button, /id="sendHeatButton"/);
  assert.match(fragment, /selectionChange="\.onTimestripSelectionChange"/);
  assert.match(fragment, /updateFinished="\.onTimestripSelectionChange"/);
  assert.match(fragment, /rememberSelections="false"/, "array replacements must not select a different timestamp");
  const enabled = button
    .match(/enabled="([^"]+)"/)[1]
    .slice(2, -1)
    .replaceAll("&amp;", "&")
    .replaceAll("%{heatSend>/hasSelection}", "selected")
    .replaceAll("%{aquariusStatus>/connected}", "connected")
    .replaceAll("%{heatSend>/busy}", "busy");
  for (const selected of [false, true]) {
    for (const connected of [null, false, true]) {
      for (const busy of [false, true]) {
        assert.equal(
          vm.runInNewContext(enabled, { selected, connected, busy }),
          selected && connected === true && !busy
        );
      }
    }
  }
  assert.match(button, /tooltip="\{i18n>timekeeping.sendHeat.action\}"/);
  for (const locale of ["en", "de"]) {
    const bundle = readBundle(locale);
    for (const key of ["action", "title", "selectHeat", "message", "sent", "connectionLost"]) {
      const text = bundle.getText(`timekeeping.sendHeat.${key}`);
      assert.ok(text.length <= (key === "message" ? 180 : 90), `${locale}: ${key} should stay concise`);
    }
    assert.match(bundle.getText("timekeeping.sendHeat.message"), locale === "en" ? /resent/ : /erneut gesendet/);
    assert.match(
      bundle.getText("timekeeping.sendHeat.connectionLost"),
      locale === "en" ? /no automatic retry/ : /keine automatische Wiederholung/
    );
    const codes = readFileSync(new URL("../webapp/model/generated/ws/HeatSendErrorCode.ts", import.meta.url), "utf8")
      .match(/"([A-Za-z]+)"/g)
      .map((code) => code.slice(1, -1));
    for (const code of codes) {
      assert.doesNotMatch(
        bundle.getText(`timekeeping.sendHeat.error.${code}`),
        /(?<!')'(?!')/,
        "message-format apostrophes must be escaped"
      );
      assert.ok(
        bundle.getText(`timekeeping.sendHeat.error.${code}`).length <= 120,
        `${locale}: ${code} should be localized and concise`
      );
    }
  }
});

function respondTimestripPage(
  controller,
  timestamps,
  {
    requestId = controller.pageRequest.id,
    hasMore = false,
    nextBefore = hasMore ? (timestamps.at(-1)?.time ?? null) : null
  } = {}
) {
  controller.socket.onmessage({
    data: JSON.stringify({
      TimeStripPage: { request_id: requestId, time_stamps: timestamps, next_before: nextBefore }
    })
  });
}

function persistedPage(count = 50, start = 1000) {
  return Array.from({ length: count }, (_, index) => ({
    ...storedTimestamp,
    time: new Date(Date.parse("2026-05-23T10:00:00Z") + (start - index) * 1000).toISOString()
  }));
}

function scrollingTimekeepingFixture() {
  const fixture = connectedTimekeepingFixture();
  fixture.controller.onBeforeShow();
  return fixture;
}

function growingEvent(actual, reason = "Growing") {
  return { getParameter: (name) => ({ reason, actual })[name] };
}

function scrollToEnd(fixture) {
  const loadedRows = fixture.controller.models.get("timestrip").getData().length;
  fixture.controller.onTimestripUpdateStarted(growingEvent(Math.max(0, loadedRows - 30)));
}

test("table scrolling appends cursor pages once and Latest resets the live window", () => {
  const fixture = scrollingTimekeepingFixture();
  const { controller, root } = fixture;
  const latest = persistedPage();
  controller.onRefreshButtonPress({});
  respondTimestripPage(controller, latest, { hasMore: true });
  const cursor = latest.at(-1).time;
  controller.onTimestripUpdateStarted(growingEvent(0, "Change"));
  assert.equal(controller.pageRequest, undefined, "scrolling away from the bottom does not fetch");
  scrollToEnd(fixture);
  assert.equal(controller.socket.sent.at(-1).GetTimestripPage.before, cursor);
  assert.equal(controller.models.get("timestripPage").getData().busy, true);
  const requests = controller.socket.sent.length;
  scrollToEnd(fixture);
  assert.equal(controller.socket.sent.length, requests, "a page already loading is not requested twice");
  const older = persistedPage(50, 950);
  respondTimestripPage(controller, older, { hasMore: true });
  assert.equal(controller.browsingOlder, true);
  assert.equal(controller.models.get("timestrip").getData().length, 100);
  assert.equal(controller.models.get("timestrip").getData()[0].time, latest[0].time);
  scrollToEnd(fixture);
  respondTimestripPage(controller, persistedPage(10, 900));
  assert.equal(controller.nextBefore, null);
  assert.equal(controller.models.get("timestrip").getData().length, 110);
  controller.onLatestPage({});
  assert.equal(controller.socket.sent.at(-1).GetTimestripPage.before, null);
  respondTimestripPage(controller, latest, { hasMore: true });
  assert.equal(controller.browsingOlder, false);
  assert.equal(controller.models.get("timestrip").getData().length, 50);
  assert.equal(root.scrollTop, 0);
});

test("Latest resets scrolling immediately within rendered rows without requiring Growing or another page", () => {
  for (const hasMore of [false, true]) {
    const { controller, root, scroll } = connectedTimekeepingFixture();
    const rows = persistedPage();
    controller.onRefreshButtonPress({});
    respondTimestripPage(controller, rows, { hasMore });
    assert.equal(controller.models.get("timestripPage").getData().atTop, true);
    scroll(100);
    assert.equal(controller.models.get("timestripPage").getData().atTop, false);
    const sorts = [];
    controller.table.getBinding = () => ({ sort: (sorters) => sorts.push(sorters) });
    assert.equal(controller.browsingOlder, false, "scrolling within rendered rows does not emit Growing");
    controller.onLatestPage({});
    assert.equal(root.scrollTop, 0, "scroll to top before the database reply arrives");
    assert.equal(controller.models.get("timestripPage").getData().atTop, true);
    assert.equal(sorts.length, 1);
    assert.equal(controller.pageRequest.before, null);
    assert.equal(controller.models.get("timestripPage").getData().busy, true);
    respondTimestripPage(controller, rows, { hasMore });
    assert.equal(controller.browsingOlder, false);
    assert.equal(controller.models.get("timestripPage").getData().busy, false);
  }
});

test("Latest follows scroll position independently of Growing, paging, and connection state", () => {
  const { controller, scroll } = connectedTimekeepingFixture();
  const page = () => controller.models.get("timestripPage").getData();
  const requests = controller.socket.sent.length;
  for (const y of [1, 100, 10, 0, -1, 0.5, 0]) {
    scroll(y);
    assert.equal(page().atTop, y <= 0);
    assert.equal(controller.browsingOlder, false);
    assert.equal(controller.socket.sent.length, requests, "position tracking never fetches pages");
  }
  scroll(100);
  controller.onStatusButtonPress();
  assert.equal(page().atTop, false, "reconnecting preserves the current position");
  controller.disconnect();
  scroll(0);
  assert.equal(page().atTop, true, "offline scrolling still updates the button state");
  scroll(100);
  controller.onExit();
  scroll(0);
  assert.equal(page().atTop, false, "destruction removes this controller's scroll listener");
});

test("the live timestrip stays at 50 persisted rows without dropping pending captures", () => {
  const { controller, storage } = connectedTimekeepingFixture();
  controller.onRefreshButtonPress({});
  respondTimestripPage(controller, persistedPage());
  const pending = { ...storedTimestamp, time: "2026-05-23T09:00:00Z", persisted: false };
  controller.unconfirmedCaptures.set(controller.timestampKey(pending.time), pending);
  controller.storeUnconfirmedCaptures();
  for (const timestamp of persistedPage(600, 2000).reverse()) {
    controller.socket.onmessage({ data: JSON.stringify({ Timestamp: { timestamp } }) });
  }
  const rows = controller.models.get("timestrip").getData();
  assert.equal(rows.length, 51);
  assert.equal(rows[0], pending);
  assert.equal(rows.filter((row) => row.persisted).length, 50);
  assert.equal(controller.nextBefore, rows.at(-1).time);
  assert.notEqual(controller.nextBefore, null);
  assert.equal(JSON.parse(storage.getItem(controller.captureStorageKey)).length, 1);
});

test("locally captured Start and Finish rows survive acknowledgements even after a growing event", () => {
  for (const handler of ["onStartButtonPress", "onFinishButtonPress"]) {
    const fixture = scrollingTimekeepingFixture();
    const { controller } = fixture;
    controller.onRefreshButtonPress({});
    respondTimestripPage(controller, persistedPage(), { hasMore: true });
    controller[handler]();
    const capture = controller.models.get("timestrip").getData()[0];
    assert.equal(capture.persisted, false);
    controller.onTimestripUpdateStarted(growingEvent(30));
    assert.equal(controller.browsingOlder, true);
    controller.socket.onmessage({
      data: JSON.stringify({ Timestamp: { timestamp: { ...capture, persisted: true } } })
    });
    const saved = controller.models
      .get("timestrip")
      .getData()
      .find((row) => row.time === capture.time);
    assert.ok(saved, "the save acknowledgement must not discard the local capture");
    assert.equal(saved.persisted, true);
    assert.equal(controller.unconfirmedCaptures.size, 0);
  }
});

test("capturing while browsing returns to the live window and scrolls to the new row without a refresh", () => {
  const fixture = scrollingTimekeepingFixture();
  const { controller, root } = fixture;
  controller.onRefreshButtonPress({});
  respondTimestripPage(controller, persistedPage(), { hasMore: true });
  scrollToEnd(fixture);
  respondTimestripPage(controller, persistedPage(50, 900), { hasMore: true });
  const sorts = [];
  controller.table.getBinding = () => ({ sort: (sorters) => sorts.push(sorters) });
  const requests = controller.socket.sent.length;
  fixture.scroll(100);
  assert.equal(controller.models.get("timestripPage").getData().atTop, false);
  controller.onFinishButtonPress();
  const capture = controller.models.get("timestrip").getData()[0];
  assert.equal(capture.persisted, false);
  assert.equal(controller.browsingOlder, false);
  assert.equal(root.scrollTop, 0);
  assert.equal(controller.models.get("timestripPage").getData().atTop, true);
  assert.deepEqual(Array.from(sorts[0]), [], "capture also resets the public growing window so scrolling can resume");
  assert.equal(controller.socket.sent.length, requests + 1, "capture does not request a fresh page");
  assert.equal(controller.models.get("timestripPage").getData().busy, false);
  controller.socket.onmessage({ data: JSON.stringify({ Timestamp: { timestamp: { ...capture, persisted: true } } }) });
  const rows = controller.models.get("timestrip").getData();
  assert.equal(rows[0].time, capture.time);
  assert.equal(rows[0].persisted, true);
  assert.equal(rows.length, 50);
});

test("an obsolete older-page reply cannot hide a capture after returning to the live view", () => {
  const fixture = scrollingTimekeepingFixture();
  const { controller } = fixture;
  controller.onRefreshButtonPress({});
  respondTimestripPage(controller, persistedPage(), { hasMore: true });
  scrollToEnd(fixture);
  const requestId = controller.pageRequest.id;
  controller.onStartButtonPress();
  const capture = controller.models.get("timestrip").getData()[0];
  assert.equal(controller.pageRequest, undefined);
  controller.socket.onmessage({ data: JSON.stringify({ Timestamp: { timestamp: { ...capture, persisted: true } } }) });
  respondTimestripPage(controller, persistedPage(50, 900), { requestId, hasMore: true });
  const rows = controller.models.get("timestrip").getData();
  assert.equal(rows[0].time, capture.time);
  assert.equal(rows[0].persisted, true);
  assert.equal(rows.length, 50);
  assert.equal(controller.browsingOlder, false);
});

test("capturing during initial loading stays visible and retains the latest-page request", () => {
  const { controller } = timekeepingFixture();
  controller.socket.readyState = FakeWebSocket.OPEN;
  controller.socket.onopen({});
  const requestId = controller.pageRequest.id;
  controller.onStartButtonPress();
  const capture = controller.models.get("timestrip").getData()[0];
  assert.equal(controller.pageRequest.id, requestId);
  assert.equal(controller.models.get("timestripPage").getData().busy, false);
  assert.equal(capture.persisted, false);
  controller.socket.onmessage({ data: JSON.stringify({ Timestamp: { timestamp: { ...capture, persisted: true } } }) });
  respondTimestripPage(controller, persistedPage(), { requestId, hasMore: true });
  const rows = controller.models.get("timestrip").getData();
  assert.equal(rows[0].time, capture.time);
  assert.equal(rows[0].persisted, true);
  assert.equal(rows.length, 50);
});

test("history browsing defers unrelated confirmations, while explicit capture returns to live timing", () => {
  const fixture = scrollingTimekeepingFixture();
  const { controller } = fixture;
  const latest = persistedPage();
  controller.onRefreshButtonPress({});
  respondTimestripPage(controller, latest, { hasMore: true });
  scrollToEnd(fixture);
  const older = persistedPage(50, 900);
  respondTimestripPage(controller, older, { hasMore: true });
  const unrelated = persistedPage(1, 2000)[0];
  controller.socket.onmessage({ data: JSON.stringify({ Timestamp: { timestamp: unrelated } }) });
  assert.equal(controller.models.get("timestrip").getData().length, 100);
  assert.equal(controller.models.get("timestrip").getData()[0].time, latest[0].time);
  const event = timestampChangeEvent(controller, "12");
  event.getSource().getBindingContext = () => ({ getObject: () => older[0] });
  controller.onHeatChange(event);
  assert.deepEqual(controller.socket.sent.at(-1), { UpdateTimestamp: { time: older[0].time, heat_nr: 12 } });
  controller.onDeleteTimestamp(event);
  popupState.dialog = false;
  confirmations.at(-1).onClose("OK");
  assert.deepEqual(controller.socket.sent.at(-1), { DeleteTimestamp: { time: older[0].time } });
  controller.onStartButtonPress();
  const capture = controller.models.get("timestrip").getData()[0];
  assert.equal(capture.persisted, false);
  controller.socket.onmessage({ data: JSON.stringify({ Timestamp: { timestamp: { ...capture, persisted: true } } }) });
  assert.equal(controller.models.get("timestrip").getData().length, 50);
  assert.equal(controller.browsingOlder, false);
  assert.equal(controller.models.get("timestrip").getData()[0].time, capture.time);
  assert.equal(controller.models.get("timestrip").getData()[0].persisted, true);
});

test("an edit within loaded older rows retains the tail and the next cursor", () => {
  const fixture = scrollingTimekeepingFixture();
  const { controller } = fixture;
  controller.onRefreshButtonPress({});
  respondTimestripPage(controller, persistedPage(), { hasMore: true });
  scrollToEnd(fixture);
  const older = persistedPage(50, 900);
  respondTimestripPage(controller, older, { hasMore: true });
  const updated = { ...older[20], heat_nr: 12 };
  controller.socket.onmessage({ data: JSON.stringify({ Timestamp: { timestamp: updated } }) });
  const rows = controller.models.get("timestrip").getData();
  assert.equal(rows.length, 100);
  assert.equal(rows.find((row) => row.time === updated.time).heat_nr, 12);
  assert.equal(controller.nextBefore, rows.at(-1).time);
  assert.equal(controller.nextBefore, older.at(-1).time);
  scrollToEnd(fixture);
  assert.equal(controller.socket.sent.at(-1).GetTimestripPage.before, rows.at(-1).time);
});

test("an older-page request in flight retains a known backdated retry without displacing the tail", () => {
  const fixture = scrollingTimekeepingFixture();
  const { controller } = fixture;
  const latest = persistedPage();
  controller.onRefreshButtonPress({});
  respondTimestripPage(controller, latest, { hasMore: true });
  scrollToEnd(fixture);
  const added = { ...latest[20], time: new Date(Date.parse(latest[20].time) + 500).toISOString() };
  controller.updateTimestamp({ ...added, persisted: false });
  controller.onRetryTimestamp(timestampChangeEvent(controller, ""));
  assert.deepEqual(controller.socket.sent.at(-1), { RetryTimestamp: { time: added.time, split: added.split } });
  controller.socket.onmessage({ data: JSON.stringify({ Timestamp: { timestamp: added } }) });
  respondTimestripPage(controller, persistedPage(50, 950), { hasMore: true });
  const rows = controller.models.get("timestrip").getData();
  assert.equal(rows.length, 101);
  assert.ok(rows.some((row) => row.time === latest.at(-1).time));
  assert.ok(rows.some((row) => row.time === added.time));
});

test("unknown confirmations during an older-page read are ignored even within the loaded timestamp range", () => {
  const fixture = scrollingTimekeepingFixture();
  const { controller } = fixture;
  const latest = persistedPage();
  controller.onRefreshButtonPress({});
  respondTimestripPage(controller, latest, { hasMore: true });
  scrollToEnd(fixture);
  const unknown = { ...latest[20], time: new Date(Date.parse(latest[20].time) + 500).toISOString() };
  controller.socket.onmessage({ data: JSON.stringify({ Timestamp: { timestamp: unknown } }) });
  assert.equal(controller.pageRequest.updates.size, 0);
  respondTimestripPage(controller, persistedPage(50, 950), { hasMore: true });
  const rows = controller.models.get("timestrip").getData();
  assert.equal(rows.length, 100);
  assert.equal(
    rows.some((row) => row.time === unknown.time),
    false
  );
});

test("an empty appended page stops loading without dropping loaded rows or unconfirmed captures", () => {
  const fixture = scrollingTimekeepingFixture();
  const { controller, storage } = fixture;
  controller.onFinishButtonPress();
  const capture = controller.models.get("timestrip").getData()[0];
  controller.onRefreshButtonPress({});
  respondTimestripPage(controller, persistedPage(), { hasMore: true });
  scrollToEnd(fixture);
  respondTimestripPage(controller, []);
  assert.equal(controller.models.get("timestrip").getData().length, 51);
  assert.equal(controller.models.get("timestrip").getData()[0], capture);
  assert.equal(controller.unconfirmedCaptures.size, 1);
  assert.equal(JSON.parse(storage.getItem(controller.captureStorageKey)).length, 1);
  const requests = controller.socket.sent.length;
  scrollToEnd(fixture);
  assert.equal(controller.socket.sent.length, requests);
  controller.onRefreshButtonPress({});
  assert.equal(controller.socket.sent.at(-1).GetTimestripPage.before, null);
  respondTimestripPage(controller, []);
  assert.equal(controller.models.get("timestrip").getData().length, 1);
});

test("late page replies are ignored and failed scroll loads wait for an explicit refresh", () => {
  const fixture = scrollingTimekeepingFixture();
  const { controller } = fixture;
  controller.onRefreshButtonPress({});
  respondTimestripPage(controller, persistedPage(), { hasMore: true });
  const original = controller.models.get("timestrip").getData()[0];
  scrollToEnd(fixture);
  const stale = controller.pageRequest.id;
  controller.onRefreshButtonPress({});
  const current = controller.pageRequest.id;
  respondTimestripPage(controller, persistedPage(), { requestId: stale });
  controller.socket.onmessage({
    data: JSON.stringify({ TimeStripPageError: { request_id: stale, error: "Obsolete" } })
  });
  assert.equal(controller.models.get("timestrip").getData()[0], original);
  assert.equal(controller.models.get("timestripPage").getData().busy, true);
  assert.deepEqual(controller.errorToasts, []);
  controller.socket.onmessage({
    data: JSON.stringify({ TimeStripPageError: { request_id: current, error: "Read failed" } })
  });
  assert.equal(controller.models.get("timestripPage").getData().busy, false);
  assert.equal(controller.browsingOlder, true);
  assert.deepEqual(controller.errorToasts, ["Read failed"]);
  const requests = controller.socket.sent.length;
  for (let count = 0; count < 5; count++) scrollToEnd(fixture);
  assert.equal(controller.socket.sent.length, requests);
  controller.onRefreshButtonPress({});
  assert.equal(controller.pageLoadFailed, false);
  respondTimestripPage(controller, persistedPage(), { hasMore: true });
});

test("a page read in flight cannot undo acknowledged captures, heat edits, or deletions", () => {
  const { controller } = connectedTimekeepingFixture();
  const rows = persistedPage();
  controller.onRefreshButtonPress({});
  respondTimestripPage(controller, rows, { hasMore: true });
  controller.onRefreshButtonPress({});
  const updated = { ...rows[0], heat_nr: 12 };
  const added = persistedPage(1, 2000)[0];
  for (const timestamp of [updated, added]) {
    controller.socket.onmessage({ data: JSON.stringify({ Timestamp: { timestamp } }) });
  }
  controller.socket.onmessage({ data: JSON.stringify({ TimestampDeleted: { time: rows[1].time } }) });
  respondTimestripPage(controller, rows, { hasMore: true });
  const current = controller.models.get("timestrip").getData();
  assert.equal(current.length, 50);
  assert.equal(current[0].time, added.time);
  assert.equal(current.find((row) => row.time === updated.time).heat_nr, 12);
  assert.equal(
    current.some((row) => row.time === rows[1].time),
    false
  );
});

test("scroll cursors retain sub-millisecond precision and offline paging does not change the view", () => {
  const fixture = scrollingTimekeepingFixture();
  const { controller } = fixture;
  const rows = Array.from({ length: 50 }, (_, index) => ({
    ...storedTimestamp,
    time: `2026-05-23T10:00:00.${String(index + 1).padStart(7, "0")}Z`
  }));
  const newer = rows.at(-1);
  const older = rows[0];
  controller.onRefreshButtonPress({});
  respondTimestripPage(controller, rows, { hasMore: true, nextBefore: older.time });
  assert.equal(controller.models.get("timestrip").getData()[0].time, newer.time);
  assert.equal(controller.nextBefore, older.time);
  controller.disconnect();
  scrollToEnd(fixture);
  assert.equal(controller.browsingOlder, false);
  assert.equal(controller.models.get("timestripPage").getData().busy, false);
  assert.equal(controller.models.get("timestrip").getData()[0].time, newer.time);
  assert.deepEqual(controller.errorToasts, []);
});

test("Growing fetches only when the next batch reaches the end of locally loaded rows", () => {
  for (const [actual, loaded, fetch] of [
    [30, 50, true],
    [60, 100, false],
    [90, 100, true]
  ]) {
    const fixture = scrollingTimekeepingFixture();
    const { controller } = fixture;
    controller.onRefreshButtonPress({});
    respondTimestripPage(controller, persistedPage(), { hasMore: true });
    controller.models.get("timestrip").setData(persistedPage(loaded));
    for (const reason of ["Binding", "Change", "Filter", "Sort", "Refresh"]) {
      controller.onTimestripUpdateStarted(growingEvent(actual, reason));
      assert.equal(controller.pageRequest, undefined);
    }
    controller.onTimestripUpdateStarted(growingEvent(actual));
    assert.equal(controller.pageRequest !== undefined, fetch);
    assert.equal(controller.browsingOlder, true);
  }
});

test("Growing after hiding, destroying, or disconnecting cannot fetch pages or notify the operator", () => {
  for (const action of ["hide", "exit", "disconnect"]) {
    const { controller } = scrollingTimekeepingFixture();
    controller.onRefreshButtonPress({});
    respondTimestripPage(controller, persistedPage(), { hasMore: true });
    if (action === "hide") controller.onBeforeHide();
    else if (action === "exit") controller.onExit();
    else controller.disconnect();
    controller.onTimestripUpdateStarted(growingEvent(30));
    assert.equal(controller.pageRequest, undefined);
    assert.deepEqual(controller.errorToasts, []);
  }
});

test("timestrip uses scroll-to-grow with Latest and Refresh instead of paging buttons", () => {
  const source = readFileSync(new URL("../webapp/view/TimekeepingTimestrip.fragment.xml", import.meta.url), "utf8");
  const view = readFileSync(new URL("../webapp/view/Timekeeping.view.xml", import.meta.url), "utf8");
  assert.match(view, /<mvc:View\b[^>]*height="100%"/);
  const page = view.match(/<Page\b(?:[^>"']|"[^"]*"|'[^']*')*>/)?.[0];
  assert.match(page, /enableScrolling="false"/);
  assert.match(view, /<IconTabBar\b[^>]*stretchContentHeight="true"/);
  assert.match(source, /growing="true"/);
  assert.match(source, /growingScrollToLoad="true"/);
  assert.match(source, /growingThreshold="30"/);
  assert.match(source, /updateStarted="\.onTimestripUpdateStarted"/);
  assert.match(view, /id="timestripScroll"/);
  assert.doesNotMatch(source, /onOlderPage|onNewerPage/);
  assert.match(source, /busy="\{timestripPage>\/busy\}"/);
  const buttons = Array.from(source.matchAll(/<Button\b(?:[^>"']|"[^"]*"|'[^']*')*\/>/g), (match) => match[0]);
  for (const handler of ["onLatestPage", "onRefreshButtonPress"]) {
    const button = buttons.find((button) => button.includes(`press=".${handler}"`));
    assert.ok(button);
    const enabled = button.match(/enabled="([^"]+)"/)?.[1];
    for (const busy of [false, true]) {
      for (const atTop of [false, true]) {
        for (const connected of [undefined, null, false, true]) {
          const expression = enabled
            .slice(2, -1)
            .replaceAll("&amp;", "&")
            .replaceAll("%{timestripPage>/busy}", "busy")
            .replaceAll("%{timestripPage>/atTop}", "atTop")
            .replaceAll("%{timestripPage>/connected}", "connected");
          assert.equal(
            vm.runInNewContext(expression, { busy, atTop, connected }),
            !busy && (handler === "onLatestPage" ? !atTop : connected === true)
          );
        }
      }
    }
  }
});

test("Aquarius connection status is independent of the WebSocket and an empty heat list", () => {
  const { controller, icons } = timekeepingFixture();
  const status = controller.models.get("aquariusStatus");
  assert.equal(status.getData().connected, null);
  const socket = controller.socket;
  socket.readyState = FakeWebSocket.OPEN;
  socket.onopen({});
  assert.equal(status.getData().connected, null, "WebSocket open does not establish the Aquarius connection");

  for (const connected of [false, true, false, true]) {
    socket.onmessage({ data: JSON.stringify({ AquariusConnectionStatus: { connected } }) });
    assert.equal(status.getData().connected, connected);
    socket.onmessage({ data: JSON.stringify({ AquariusHeats: { heats: [] } }) });
    assert.equal(status.getData().connected, connected, "no open heats is not a connection-status signal");
    assert.equal(icons.at(-1), "sap-icon://connected", "Aquarius status must not change the WebSocket indicator");
  }
  assert.deepEqual(controller.errorToasts, []);
});

test("Aquarius status resets to unknown on WebSocket loss, reconnect, hide, and destruction", () => {
  for (const action of ["close", "reconnect", "hide", "exit"]) {
    const { controller } = connectedTimekeepingFixture();
    const socket = controller.socket;
    const queuedMessage = socket.onmessage;
    const status = controller.models.get("aquariusStatus");
    socket.onmessage({ data: JSON.stringify({ AquariusConnectionStatus: { connected: true } }) });
    assert.equal(status.getData().connected, true);

    if (action === "close") {
      socket.readyState = FakeWebSocket.CLOSED;
      socket.onclose({});
    } else if (action === "reconnect") {
      controller.onStatusButtonPress();
    } else if (action === "hide") {
      controller.onBeforeHide();
    } else {
      controller.onExit();
    }
    assert.equal(status.getData().connected, null, action);
    queuedMessage({ data: JSON.stringify({ AquariusConnectionStatus: { connected: true } }) });
    assert.equal(status.getData().connected, null, "queued events from the old socket must not restore stale status");
    if (action === "reconnect") {
      controller.socket.onmessage({ data: JSON.stringify({ AquariusConnectionStatus: { connected: false } }) });
      assert.equal(status.getData().connected, false, "only the new socket can report the current status");
    }
    controller.onExit();
  }
});

test("Aquarius tab uses an inline text-sized status icon and localized tooltips for all connection states", () => {
  const source = readFileSync(new URL("../webapp/view/Timekeeping.view.xml", import.meta.url), "utf8");
  assert.match(source, /<IconTabBar\b[^>]*headerMode="Inline"/);
  const tab = Array.from(source.matchAll(/<IconTabFilter\b(?:[^>"']|"[^"]*"|'[^']*')*>/g), (match) => match[0]).find(
    (tag) => tag.includes('text="Aquarius"')
  );
  assert.ok(tab, "status belongs on the Aquarius tab header");
  assert.doesNotMatch(tab, /design="Horizontal"/);
  for (const locale of ["de", "en"]) {
    const bundle = readBundle(locale);
    for (const [connected, icon, color, key] of [
      [null, "question-mark", "Neutral", "unknown"],
      [false, "disconnected", "Negative", "disconnected"],
      [true, "connected", "Positive", "connected"]
    ]) {
      const evaluate = (attribute) => {
        const binding = tab.match(new RegExp(`\\b${attribute}="([^"]+)"`))?.[1];
        assert.ok(binding?.startsWith("{="), attribute);
        const expression = binding
          .slice(2, -1)
          .replaceAll("%{aquariusStatus>/connected}", "connected")
          .replace(/\$\{i18n>([\w.-]+)\}/g, (_, key) => JSON.stringify(bundle.getText(key)));
        return vm.runInNewContext(expression, { connected });
      };
      assert.equal(evaluate("icon"), `sap-icon://${icon}`);
      assert.equal(evaluate("iconColor"), color);
      assert.equal(evaluate("tooltip"), bundle.getText(`timekeeping.aquarius.${key}`));
    }
  }
});

function timestampChangeEvent(controller, value) {
  const timestamp = controller.models.get("timestrip").getData()[0];
  const source = {
    value,
    selectedKey: value,
    getBindingContext: () => ({ getObject: () => timestamp }),
    setValue(value) {
      this.value = value;
    },
    setSelectedKey(key) {
      this.selectedKey = key;
    }
  };
  return controlEvent({ value }, source);
}

function confirmTimestampDeletion(controller, action = "OK") {
  const event = timestampChangeEvent(controller, "");
  controller.onDeleteTimestamp(event);
  const confirmation = confirmations.at(-1);
  popupState.dialog = false;
  confirmation.onClose(action);
}

test("offline start/finish captures remain visible and unconfirmed, with operator feedback and no send", () => {
  for (const state of [undefined, 0, FakeWebSocket.CLOSED]) {
    for (const [handler, split] of [
      ["onStartButtonPress", "Start"],
      ["onFinishButtonPress", "Finish"]
    ]) {
      const { controller } = timekeepingFixture();
      const socket = controller.socket;
      if (state === undefined) controller.disconnect();
      else socket.readyState = state;
      controller[handler]();
      const capture = controller.models.get("timestrip").getData()[0];
      assert.equal(capture.split, split);
      assert.equal(capture.persisted, false);
      assert.ok(Number.isFinite(Date.parse(capture.time)), "the original capture time remains available");
      assert.equal(controller.unconfirmedCaptures.size, 1);
      assert.equal(socket.sent.length, 0);
      assert.deepEqual(controller.errorToasts, ["timekeeping.notConnected"]);
      assert.deepEqual(controller.infoToasts, []);
    }
  }
});

test("captures are buffered with their original time and split before a command can be sent", () => {
  for (const [handler, split] of [
    ["onStartButtonPress", "Start"],
    ["onFinishButtonPress", "Finish"]
  ]) {
    const { controller, storage } = timekeepingFixture();
    const socket = controller.socket;
    socket.readyState = FakeWebSocket.OPEN;
    socket.send = (data) => {
      const command = JSON.parse(data);
      const payload = command.AddTimestamp;
      assert.equal(payload.split, split);
      assert.deepEqual(JSON.parse(storage.getItem(controller.captureStorageKey)), [{ time: payload.time, split }]);
      FakeWebSocket.prototype.send.call(socket, data);
    };
    controller[handler]();
    assert.equal(controller.models.get("timestrip").getData()[0].persisted, false);
    assert.equal(socket.sent.length, 1);
    assert.deepEqual(controller.infoToasts, []);
  }
});

test("a reload and re-login restore an offline capture in the same tab without sending it automatically", () => {
  const first = timekeepingFixture();
  first.controller.disconnect();
  first.controller.onFinishButtonPress();
  const original = first.controller.models.get("timestrip").getData()[0];
  first.controller.onExit();
  const { controller, storage } = timekeepingFixture({ storage: first.storage });
  const restored = controller.models.get("timestrip").getData()[0];
  assert.equal(restored.time, original.time);
  assert.equal(restored.split, original.split);
  assert.equal(restored.persisted, false);
  assert.equal(controller.unconfirmedCaptures.size, 1);
  assert.deepEqual(controller.socket.sent, []);
  const regattaModel = new JSONModel({ id: 7 });
  const identity = new JSONModel({ authenticated: false, username: "anonymous" });
  controller.component.getModel = (name) => (name === ModelNames.Identity ? identity : regattaModel);
  identity.setData({ authenticated: true, username: "timekeeper" });
  controller.socket.readyState = FakeWebSocket.OPEN;
  controller.socket.onopen({});
  respondTimestripPage(controller, []);
  assert.deepEqual(controller.socket.sent, [{ GetTimestripPage: { before: null, request_id: 1 } }]);
  controller.onRetryTimestamp(timestampChangeEvent(controller, ""));
  assert.deepEqual(controller.socket.sent.at(-1), { RetryTimestamp: { time: original.time, split: original.split } });
  assert.equal(controller.models.get("timestrip").getData()[0].persisted, false);
  assert.deepEqual(JSON.parse(storage.getItem(controller.captureStorageKey)), [
    { time: original.time, split: original.split }
  ]);
});

test("only persisted acknowledgements or pages clear the restored capture buffer", () => {
  for (const kind of ["Timestamp", "TimeStripPage"]) {
    for (const persisted of [false, true]) {
      const storage = new FakeSessionStorage();
      const key = "regatta-infopoint.timekeeping.pending.v1.7";
      storage.setItem(key, JSON.stringify([{ time: "2026-05-23T10:00:00.000Z", split: "Start" }]));
      const { controller } = timekeepingFixture({ storage });
      controller.socket.readyState = FakeWebSocket.OPEN;
      controller.socket.onopen({});
      const timestamp = { ...storedTimestamp, persisted };
      if (kind === "Timestamp") controller.socket.onmessage({ data: JSON.stringify({ Timestamp: { timestamp } }) });
      else respondTimestripPage(controller, [timestamp]);
      assert.equal(storage.getItem(key) === null, persisted);
      const reloaded = timekeepingFixture({ storage }).controller;
      assert.equal(reloaded.unconfirmedCaptures.size, persisted ? 0 : 1);
    }
  }
});

test("a persisted row for another split cannot discard a restored capture with the same time", () => {
  for (const kind of ["Timestamp", "TimeStripPage"]) {
    const storage = new FakeSessionStorage();
    const key = "regatta-infopoint.timekeeping.pending.v1.7";
    const pending = JSON.stringify([{ time: storedTimestamp.time, split: "Finish" }]);
    storage.setItem(key, pending);
    const { controller } = timekeepingFixture({ storage });
    controller.socket.readyState = FakeWebSocket.OPEN;
    controller.socket.onopen({});
    if (kind === "Timestamp")
      controller.socket.onmessage({ data: JSON.stringify({ Timestamp: { timestamp: storedTimestamp } }) });
    else respondTimestripPage(controller, [storedTimestamp]);
    assert.equal(controller.models.get("timestrip").getData()[0].split, "Finish");
    assert.equal(controller.models.get("timestrip").getData()[0].persisted, false);
    assert.equal(storage.getItem(key), pending);
    assert.deepEqual(controller.infoToasts, []);
  }
});

test("pending capture buffers remain separate across regattas and tabs", () => {
  const storage = new FakeSessionStorage();
  const key = "regatta-infopoint.timekeeping.pending.v1.7";
  const original = JSON.stringify([{ time: "2026-05-23T10:00:00Z", split: "Start" }]);
  storage.setItem(key, original);
  storage.setItem("unrelated", "keep");
  const otherRegatta = timekeepingFixture({ storage, regattaId: 8 });
  assert.equal(otherRegatta.controller.unconfirmedCaptures.size, 0);
  otherRegatta.controller.onFinishButtonPress();
  assert.equal(storage.getItem(key), original);
  assert.equal(storage.getItem("unrelated"), "keep");
  assert.equal(JSON.parse(storage.getItem(otherRegatta.controller.captureStorageKey)).length, 1);
  const separateTab = timekeepingFixture();
  assert.equal(separateTab.controller.unconfirmedCaptures.size, 0);
  assert.equal(storage.getItem(key), original);
});

test("send failures and server rejections do not remove browser-buffered captures", () => {
  for (const failure of ["send", "server"]) {
    const { controller, storage } = timekeepingFixture();
    controller.socket.readyState = FakeWebSocket.OPEN;
    if (failure === "send") {
      controller.socket.send = () => {
        throw new Error("Synthetic send failure");
      };
    }
    controller.onStartButtonPress();
    if (failure === "server") {
      controller.socket.onmessage({ data: JSON.stringify({ Error: { error: "Rejected" } }) });
    }
    const original = controller.models.get("timestrip").getData()[0];
    const reloaded = timekeepingFixture({ storage }).controller;
    assert.equal(reloaded.models.get("timestrip").getData()[0].time, original.time);
    assert.equal(reloaded.models.get("timestrip").getData()[0].persisted, false);
    assert.deepEqual(reloaded.socket.sent, []);
  }
});

test("browser storage failures are visible without preventing capture or claiming persistence", () => {
  for (const operation of ["getItem", "setItem"]) {
    const storage = new FakeSessionStorage();
    storage[operation] = () => {
      throw new Error("Storage unavailable");
    };
    const { controller } = timekeepingFixture({ storage });
    controller.socket.readyState = FakeWebSocket.OPEN;
    assert.doesNotThrow(() => controller.onStartButtonPress());
    assert.equal(controller.models.get("timestrip").getData()[0].persisted, false);
    assert.equal(controller.socket.sent.length, 1);
    assert.ok(controller.errorToasts.includes("timekeeping.captureStorageFailed"));
    assert.deepEqual(controller.infoToasts, []);
  }
});

test("invalid browser buffers are reported and are not overwritten by later captures", () => {
  for (const raw of [
    "",
    "invalid JSON",
    "{}",
    "[null]",
    JSON.stringify([{ time: "invalid", split: "Start" }]),
    JSON.stringify([{ time: "2026-05-23T10:00:00Z", split: "Stop" }])
  ]) {
    const storage = new FakeSessionStorage();
    const key = "regatta-infopoint.timekeeping.pending.v1.7";
    storage.setItem(key, raw);
    const { controller } = timekeepingFixture({ storage });
    controller.onStartButtonPress();
    assert.equal(storage.getItem(key), raw);
    assert.equal(controller.models.get("timestrip").getData()[0].persisted, false);
    assert.ok(controller.errorToasts.includes("timekeeping.captureStorageFailed"));
  }
});

test("late regatta bootstrap buffers captures once the correct regatta is known", async () => {
  let resolve;
  const regattaPromise = new Promise((done) => {
    resolve = done;
  });
  const { controller, storage } = timekeepingFixture({ regattaId: null, regattaPromise });
  controller.onFinishButtonPress();
  const original = controller.models.get("timestrip").getData()[0];
  assert.equal(controller.captureStorageKey, undefined);
  assert.ok(controller.errorToasts.includes("timekeeping.captureStorageFailed"));
  resolve(new JSONModel({ id: 7 }));
  await setImmediate();
  assert.deepEqual(JSON.parse(storage.getItem(controller.captureStorageKey)), [
    { time: original.time, split: "Finish" }
  ]);
  assert.equal(controller.models.get("timestrip").getData()[0], original);
});

test("a regatta lookup from a hidden view cannot restore stale data or open another connection", async () => {
  let resolve;
  const regattaPromise = new Promise((done) => {
    resolve = done;
  });
  const { controller, storage } = timekeepingFixture({ regattaId: null, regattaPromise });
  const rows = controller.models.get("timestrip").getData();
  controller.onBeforeHide();
  resolve(new JSONModel({ id: 7 }));
  await setImmediate();
  assert.equal(controller.socket, undefined);
  assert.equal(controller.models.get("timestrip").getData(), rows);
  assert.equal(controller.captureStorageKey, undefined);
  assert.equal(storage.data.size, 0);
});

test("a successful send is not persistence confirmation, and a server rejection preserves the capture", () => {
  const { controller } = connectedTimekeepingFixture();
  controller.onFinishButtonPress();
  const capture = controller.models.get("timestrip").getData()[0];
  assert.deepEqual(controller.socket.sent, [{ AddTimestamp: { time: capture.time, split: "Finish" } }]);
  assert.equal(capture.persisted, false);
  assert.deepEqual(controller.infoToasts, []);
  controller.socket.onmessage({ data: JSON.stringify({ Error: { error: "Persistence rejected" } }) });
  assert.deepEqual(controller.errorToasts, ["Persistence rejected"]);
  assert.equal(controller.models.get("timestrip").getData()[0], capture);
  assert.equal(controller.unconfirmedCaptures.size, 1);
  assert.deepEqual(controller.infoToasts, []);
});

test("send exceptions are visible and retain the unconfirmed capture", () => {
  const { controller } = connectedTimekeepingFixture();
  controller.socket.send = () => {
    throw new Error("Synthetic send failure");
  };
  assert.doesNotThrow(() => controller.onStartButtonPress());
  assert.equal(controller.models.get("timestrip").getData()[0].persisted, false);
  assert.equal(controller.unconfirmedCaptures.size, 1);
  assert.deepEqual(controller.errorToasts, ["timekeeping.sendFailed"]);
});

test("reconnect pages retain unconfirmed captures without automatically replaying them", () => {
  const { controller } = connectedTimekeepingFixture();
  controller.onStartButtonPress();
  const capture = controller.models.get("timestrip").getData()[0];
  controller.onStatusButtonPress();
  const socket = controller.socket;
  socket.readyState = FakeWebSocket.OPEN;
  socket.onopen({});
  respondTimestripPage(controller, [storedTimestamp]);
  assert.equal(controller.models.get("timestrip").getData()[0], capture);
  assert.equal(controller.models.get("timestrip").getData().length, 2);
  assert.deepEqual(socket.sent, [{ GetTimestripPage: { before: null, request_id: 2 } }]);
  assert.equal(controller.unconfirmedCaptures.size, 1);
});

test("manual retries preserve the original time and split until persistence is acknowledged", () => {
  for (const split of ["Start", "Finish"]) {
    const { controller } = connectedTimekeepingFixture();
    const capture = { ...storedTimestamp, time: "2026-05-23T11:00:00.1234567Z", split, persisted: false };
    controller.unconfirmedCaptures.set(controller.timestampKey(capture.time), capture);
    controller.updateTimestamp(capture);
    const event = timestampChangeEvent(controller, "");
    controller.onRetryTimestamp(event);
    controller.onRetryTimestamp(event);
    assert.deepEqual(controller.socket.sent, [
      { RetryTimestamp: { time: capture.time, split } },
      { RetryTimestamp: { time: capture.time, split } }
    ]);
    assert.equal(controller.models.get("timestrip").getData()[0], capture);
    assert.equal(capture.persisted, false);
    assert.equal(controller.unconfirmedCaptures.size, 1);
    assert.deepEqual(controller.infoToasts, []);
    const confirmed = { ...capture, persisted: true, heat_nr: 12, bib: 256 };
    controller.socket.onmessage({ data: JSON.stringify({ Timestamp: { timestamp: confirmed } }) });
    assert.deepEqual({ ...controller.models.get("timestrip").getData()[0] }, confirmed);
    assert.equal(controller.models.get("timestrip").getData().length, 2);
    assert.equal(controller.unconfirmedCaptures.size, 0);
    assert.deepEqual(controller.infoToasts, ["timekeeping.timestampConfirmed"]);
    controller.onRetryTimestamp(timestampChangeEvent(controller, ""));
    assert.equal(controller.socket.sent.length, 2, "confirmed rows are not retried");
  }
});

test("offline retries retain the capture and reconnecting still does not replay it automatically", () => {
  for (const state of [undefined, FakeWebSocket.CONNECTING, FakeWebSocket.CLOSED]) {
    const { controller } = connectedTimekeepingFixture();
    const capture = { ...storedTimestamp, persisted: false };
    controller.unconfirmedCaptures.set(controller.timestampKey(capture.time), capture);
    controller.models.get("timestrip").setData([capture]);
    const socket = controller.socket;
    if (state === undefined) controller.disconnect();
    else socket.readyState = state;
    controller.onRetryTimestamp(timestampChangeEvent(controller, ""));
    assert.equal(controller.models.get("timestrip").getData()[0], capture);
    assert.deepEqual(socket.sent, []);
    assert.deepEqual(controller.errorToasts, ["timekeeping.notConnected"]);
    controller.onStatusButtonPress();
    controller.socket.readyState = FakeWebSocket.OPEN;
    controller.socket.onopen({});
    respondTimestripPage(controller, []);
    assert.deepEqual(controller.socket.sent, [{ GetTimestripPage: { before: null, request_id: 2 } }]);
    assert.equal(controller.models.get("timestrip").getData()[0], capture);
  }
});

test("failed sends and server rejections leave retryable timestamps unconfirmed", () => {
  for (const failure of ["send", "server"]) {
    const { controller } = connectedTimekeepingFixture();
    const capture = { ...storedTimestamp, persisted: false };
    controller.unconfirmedCaptures.set(controller.timestampKey(capture.time), capture);
    controller.models.get("timestrip").setData([capture]);
    if (failure === "send") {
      controller.socket.send = () => {
        throw new Error("Synthetic retry send failure");
      };
    }
    assert.doesNotThrow(() => controller.onRetryTimestamp(timestampChangeEvent(controller, "")));
    if (failure === "server") {
      controller.socket.onmessage({ data: JSON.stringify({ Error: { error: "Retry rejected" } }) });
    }
    assert.equal(controller.models.get("timestrip").getData()[0], capture);
    assert.equal(capture.persisted, false);
    assert.equal(controller.unconfirmedCaptures.size, 1);
    assert.deepEqual(controller.infoToasts, []);
    assert.deepEqual(controller.errorToasts, [failure === "send" ? "timekeeping.sendFailed" : "Retry rejected"]);
  }
});

test("persisted timestamp acknowledgements replace captures rather than duplicate equivalent UTC times", () => {
  const { controller } = connectedTimekeepingFixture();
  // Include a zero-millisecond timestamp to exercise Rust's omission of .000 in serialized UTC values.
  const capture = { ...storedTimestamp, time: "2026-05-23T11:00:00.000Z", persisted: false };
  controller.unconfirmedCaptures.set(controller.timestampKey(capture.time), capture);
  controller.updateTimestamp(capture);
  const confirmed = { ...capture, time: "2026-05-23T11:00:00Z", persisted: true };
  controller.socket.onmessage({ data: JSON.stringify({ Timestamp: { timestamp: confirmed } }) });
  const rows = controller.models.get("timestrip").getData();
  assert.equal(rows.length, 2);
  assert.equal(rows[0].persisted, true);
  assert.equal(controller.unconfirmedCaptures.size, 0);
  assert.deepEqual(controller.infoToasts, ["timekeeping.timestampConfirmed"]);
});

test("only persisted page rows reconcile unconfirmed captures", () => {
  for (const persisted of [false, true]) {
    const { controller } = connectedTimekeepingFixture();
    controller.onFinishButtonPress();
    const capture = controller.models.get("timestrip").getData()[0];
    controller.onRefreshButtonPress({});
    respondTimestripPage(controller, [{ ...capture, persisted }, storedTimestamp]);
    assert.equal(controller.models.get("timestrip").getData().length, 2);
    assert.equal(controller.models.get("timestrip").getData()[0].persisted, persisted);
    assert.equal(controller.unconfirmedCaptures.size, persisted ? 0 : 1);
  }
});

test("offline and rejected deletions keep the persisted row; only the success acknowledgement removes it", () => {
  for (const connected of [false, true]) {
    const { controller } = connectedTimekeepingFixture();
    if (!connected) controller.disconnect();
    const timestamp = controller.models.get("timestrip").getData()[0];
    const socket = controller.socket;
    confirmTimestampDeletion(controller);
    assert.equal(controller.models.get("timestrip").getData()[0], timestamp);
    if (connected) {
      assert.deepEqual(socket.sent, [{ DeleteTimestamp: { time: timestamp.time } }]);
      socket.onmessage({ data: JSON.stringify({ Error: { error: "Delete rejected" } }) });
      assert.equal(controller.models.get("timestrip").getData()[0], timestamp);
      assert.deepEqual(controller.errorToasts, ["Delete rejected"]);
      assert.deepEqual(controller.infoToasts, []);
      socket.onmessage({ data: JSON.stringify({ TimestampDeleted: { time: "2026-05-23T10:00:00.000Z" } }) });
      assert.equal(controller.models.get("timestrip").getData().length, 0);
      assert.deepEqual(controller.infoToasts, ["timekeeping.timestampDeleted"]);
    } else {
      assert.deepEqual(controller.errorToasts, ["timekeeping.notConnected"]);
    }
  }
});

test("cancelling deletion leaves the timestrip and socket unchanged", () => {
  const { controller } = connectedTimekeepingFixture();
  confirmTimestampDeletion(controller, "CANCEL");
  assert.equal(controller.models.get("timestrip").getData().length, 1);
  assert.deepEqual(controller.socket.sent, []);
});

test("Delete and Mac Backspace confirm the selected row once, with no write before OK or removal before acknowledgement", () => {
  for (const key of ["Delete", "Backspace"]) {
    for (const action of ["OK", "CANCEL"]) {
      const { controller, root } = connectedTimekeepingFixture();
      const row = controller.models.get("timestrip").getData()[0];
      controller.table.getSelectedItem = () => ({
        getBindingContext: (name) => {
          assert.equal(name, "timestrip");
          return { getObject: () => row };
        }
      });
      const before = confirmations.length;
      const down = captureKeyEvent(root, { key, code: key });
      controller.keyListener(down);
      assert.equal(confirmations.length, before + 1);
      assert.equal(confirmations.at(-1).title, "timekeeping.deleteTimestamp.title");
      assert.equal(confirmations.at(-1).initialFocus, "CANCEL", "Enter initially activates Cancel, not OK");
      assert.deepEqual(controller.socket.sent, [], "opening confirmation does not send a delete command");
      assert.equal(controller.models.get("timestrip").getData()[0], row);
      for (let index = 0; index < 4; index++) {
        const repeat = captureKeyEvent(root, { key, code: key, repeat: true });
        controller.keyListener(repeat);
        assert.equal(repeat.prevented, 1);
      }
      assert.equal(confirmations.length, before + 1, "holding the key must not open multiple dialogs");
      const up = captureKeyEvent(root, { key, code: key });
      controller.keyUpListener(up);
      assert.equal(up.prevented, 1);
      popupState.dialog = false;
      confirmations.at(-1).onClose(action);
      assert.equal(controller.models.get("timestrip").getData()[0], row);
      if (action === "OK") {
        assert.deepEqual(controller.socket.sent, [{ DeleteTimestamp: { time: row.time } }]);
        controller.socket.onmessage({ data: JSON.stringify({ TimestampDeleted: { time: row.time } }) });
        assert.equal(controller.models.get("timestrip").getData().length, 0);
      } else {
        assert.deepEqual(controller.socket.sent, []);
      }
      assert.equal(controller.unconfirmedCaptures.size, 0, "Delete must not capture a start or finish");
    }
  }
});

test("keyboard deletion does nothing without a bound selection and protects unconfirmed captures", () => {
  const { controller, root } = connectedTimekeepingFixture();
  const before = confirmations.length;
  for (const selection of [null, { getBindingContext: () => undefined }]) {
    controller.table.getSelectedItem = () => selection;
    controller.keyListener(captureKeyEvent(root, { key: "Delete", code: "Delete" }));
    assert.equal(confirmations.length, before);
  }
  const unconfirmed = { ...storedTimestamp, persisted: false };
  controller.models.get("timestrip").setData([unconfirmed]);
  controller.table.getSelectedItem = () => ({ getBindingContext: () => ({ getObject: () => unconfirmed }) });
  controller.keyListener(captureKeyEvent(root, { key: "Delete", code: "Delete" }));
  assert.equal(confirmations.length, before);
  assert.deepEqual(controller.socket.sent, []);
  assert.equal(controller.models.get("timestrip").getData()[0], unconfirmed);
  assert.deepEqual(controller.errorToasts, ["timekeeping.deleteTimestamp.unconfirmed"]);
});

test("keyboard deletion leaves editors, modifiers, and open interactive popups alone", () => {
  const { controller, root } = connectedTimekeepingFixture();
  controller.table.getSelectedItem = () => ({ getBindingContext: () => ({ getObject: () => storedTimestamp }) });
  const before = confirmations.length;
  for (const key of ["Delete", "Backspace"]) {
    for (const target of [
      new FakeElement("input", {}, root),
      new FakeElement("textarea", {}, root),
      new FakeElement("div", { contenteditable: "true" }, root),
      new FakeElement("span", {}, new FakeElement("div", { role: "combobox" }, root))
    ]) {
      const event = captureKeyEvent(target, { key, code: key });
      controller.keyListener(event);
      assert.equal(event.prevented, 0, "typing Delete/Backspace in an editor must retain normal editing");
    }
    for (const modifier of ["ctrlKey", "altKey", "metaKey", "shiftKey", "defaultPrevented", "isComposing"]) {
      controller.keyListener(captureKeyEvent(root, { key, code: key, [modifier]: true }));
    }
    for (const popup of ["dialog", "popover"]) {
      popupState[popup] = true;
      controller.keyListener(captureKeyEvent(root, { key, code: key }));
      popupState[popup] = false;
    }
  }
  assert.equal(confirmations.length, before);
  assert.deepEqual(controller.socket.sent, []);
});

test("keyboard deletion keeps the original confirmation target even if selection changes", () => {
  const { controller, root } = connectedTimekeepingFixture();
  const first = { ...storedTimestamp };
  const second = { ...storedTimestamp, time: "2026-05-23T10:01:00Z" };
  controller.models.get("timestrip").setData([first, second]);
  let selected = first;
  controller.table.getSelectedItem = () => ({ getBindingContext: () => ({ getObject: () => selected }) });
  popupState.toast = true;
  controller.keyListener(captureKeyEvent(root, { key: "Delete", code: "Delete" }));
  selected = second;
  popupState.dialog = false;
  confirmations.at(-1).onClose("OK");
  assert.deepEqual(controller.socket.sent, [{ DeleteTimestamp: { time: first.time } }]);
  controller.socket.onmessage({ data: JSON.stringify({ TimestampDeleted: { time: first.time } }) });
  assert.equal(controller.models.get("timestrip").getData().length, 1);
  assert.equal(controller.models.get("timestrip").getData()[0], second);
});

test("row buttons and keyboard confirmation show localized timestamp/split without UTC", () => {
  const originalTimezone = process.env.TZ;
  const time = "2026-05-23T10:00:00.123456789Z";
  try {
    process.env.TZ = "Europe/Berlin";
    for (const locale of ["de", "en"]) {
      for (const split of ["Start", "Finish"]) {
        for (const trigger of ["button", "keyboard"]) {
          const { controller, root } = connectedTimekeepingFixture();
          const row = { ...storedTimestamp, time, split };
          controller.models.get("timestrip").setData([row]);
          controller.component.getResourceBundle = () => readBundle(locale);
          controller.table.getSelectedItem = () => ({ getBindingContext: () => ({ getObject: () => row }) });
          const before = confirmations.length;
          if (trigger === "button") controller.onDeleteTimestamp(timestampChangeEvent(controller, ""));
          else controller.keyListener(captureKeyEvent(root, { key: "Delete", code: "Delete" }));
          assert.equal(confirmations.length, before + 1);
          const prompt =
            locale === "de"
              ? "Möchten Sie diesen Zeitstempel wirklich löschen?"
              : "Are you sure you want to delete this timestamp?";
          const timestampLabel = locale === "de" ? "Zeitstempel" : "Timestamp";
          const splitLabel = locale === "de" && split === "Finish" ? "Ziel" : split;
          const splitCaption = locale === "de" ? "Ereignis" : "Split";
          assert.equal(
            confirmations.at(-1).message,
            `${prompt}\n\n${timestampLabel}: 23.05.2026 12:00:00.123\n${splitCaption}: ${splitLabel}`
          );
          assert.doesNotMatch(confirmations.at(-1).message, /UTC:/);
          assert.deepEqual(controller.socket.sent, [], "displaying the row identity does not send a delete command");
          popupState.dialog = false;
          confirmations.at(-1).onClose("CANCEL");
        }
      }
    }
  } finally {
    if (originalTimezone === undefined) delete process.env.TZ;
    else process.env.TZ = originalTimezone;
  }
});

test("deletion uses the originally confirmed row time even if the row object changes", () => {
  for (const trigger of ["button", "keyboard"]) {
    const { controller, root } = connectedTimekeepingFixture();
    const row = controller.models.get("timestrip").getData()[0];
    const originalTime = row.time;
    controller.component.getResourceBundle = () => readBundle("en");
    controller.table.getSelectedItem = () => ({ getBindingContext: () => ({ getObject: () => row }) });
    if (trigger === "button") controller.onDeleteTimestamp(timestampChangeEvent(controller, ""));
    else controller.keyListener(captureKeyEvent(root, { key: "Delete", code: "Delete" }));
    const confirmation = confirmations.at(-1);
    assert.ok(confirmation.message.includes(`Timestamp: ${controller.formatter.timestamp(originalTime)}`));
    assert.ok(confirmation.message.includes("Split: Start"));
    row.time = "2026-05-23T11:00:00Z";
    row.split = "Finish";
    popupState.dialog = false;
    confirmation.onClose("OK");
    assert.deepEqual(controller.socket.sent, [{ DeleteTimestamp: { time: originalTime } }]);
  }
});

test("offline keyboard deletion still confirms but cannot remove the persisted row or imply a successful write", () => {
  const { controller, root } = connectedTimekeepingFixture();
  const row = controller.models.get("timestrip").getData()[0];
  const socket = controller.socket;
  controller.table.getSelectedItem = () => ({ getBindingContext: () => ({ getObject: () => row }) });
  controller.disconnect();
  const before = confirmations.length;
  controller.keyListener(captureKeyEvent(root, { key: "Delete", code: "Delete" }));
  assert.equal(confirmations.length, before + 1);
  popupState.dialog = false;
  confirmations.at(-1).onClose("OK");
  assert.deepEqual(socket.sent, []);
  assert.equal(controller.models.get("timestrip").getData()[0], row);
  assert.deepEqual(controller.errorToasts, ["timekeeping.notConnected"]);
  assert.deepEqual(controller.infoToasts, []);
});

test("failed writes leave the view unchanged and refresh reads a fresh database page on the existing socket", () => {
  const { controller } = connectedTimekeepingFixture();
  const socket = controller.socket;
  const timestamp = controller.models.get("timestrip").getData()[0];
  confirmTimestampDeletion(controller);
  socket.onmessage({ data: JSON.stringify({ Error: { error: "Delete rejected" } }) });
  assert.equal(controller.models.get("timestrip").getData()[0], timestamp);
  controller.onRefreshButtonPress({});
  assert.equal(controller.socket, socket);
  assert.equal(socket.closeCalls, 0);
  respondTimestripPage(controller, [storedTimestamp]);
  assert.equal(controller.models.get("timestrip").getData()[0].persisted, true);
  assert.deepEqual(socket.sent.at(-1), { GetTimestripPage: { before: null, request_id: 2 } });
});

test("timestamp matching retains distinct sub-millisecond server times", () => {
  const { controller } = connectedTimekeepingFixture();
  const first = { ...storedTimestamp, time: "2026-05-23T10:00:00.123100Z" };
  const second = { ...storedTimestamp, time: "2026-05-23T10:00:00.123200Z" };
  controller.models.get("timestrip").setData([first, second]);
  controller.socket.onmessage({
    data: JSON.stringify({ Timestamp: { timestamp: { ...first, time: "2026-05-23T10:00:00.1231Z", heat_nr: 12 } } })
  });
  assert.equal(controller.models.get("timestrip").getData().length, 2);
  assert.equal(controller.models.get("timestrip").getData()[0], second);
  controller.socket.onmessage({ data: JSON.stringify({ TimestampDeleted: { time: "2026-05-23T10:00:00.1231Z" } }) });
  assert.deepEqual(Array.from(controller.models.get("timestrip").getData()), [second]);
});

test("heat editing restores the confirmed value until acknowledged, including offline and rejected writes", () => {
  for (const connected of [false, true]) {
    const { controller } = connectedTimekeepingFixture();
    if (!connected) controller.disconnect();
    const event = timestampChangeEvent(controller, "12");
    controller.onHeatChange(event);
    assert.equal(event.getSource().value, "7");
    assert.equal(event.getSource().selectedKey, "7");
    const row = controller.models.get("timestrip").getData()[0];
    assert.equal(row.heat_nr, 7);
    assert.equal(row.persisted, true);
    if (connected) {
      assert.deepEqual(controller.socket.sent, [{ UpdateTimestamp: { time: row.time, heat_nr: 12 } }]);
      controller.socket.onmessage({ data: JSON.stringify({ Error: { error: "Heat update rejected" } }) });
      assert.equal(row.heat_nr, 7);
      assert.deepEqual(controller.errorToasts, ["Heat update rejected"]);
      controller.socket.onmessage({ data: JSON.stringify({ Timestamp: { timestamp: { ...row, heat_nr: 12 } } }) });
      assert.equal(controller.models.get("timestrip").getData()[0].heat_nr, 12);
    } else {
      assert.deepEqual(controller.errorToasts, ["timekeeping.notConnected"]);
    }
  }
});

test("heat assignment rejects partial, fractional, empty, and out-of-range input without sending", () => {
  for (const value of ["", " ", "12x", "12.5", "1e2", "-1", "0", "32768", "Infinity"]) {
    const { controller } = connectedTimekeepingFixture();
    const event = timestampChangeEvent(controller, value);
    controller.onHeatChange(event);
    assert.equal(event.getSource().value, "7", value);
    assert.deepEqual(controller.socket.sent, [], value);
    assert.deepEqual(controller.errorToasts, ["timekeeping.invalidHeat"], value);
  }
});

test("heat assignment accepts whole-number bounds, leading zeros, and surrounding whitespace", () => {
  for (const [value, heatNr] of [
    ["1", 1],
    ["32767", 32767],
    ["0012", 12],
    [" 12 ", 12]
  ]) {
    const { controller } = connectedTimekeepingFixture();
    controller.onHeatChange(timestampChangeEvent(controller, value));
    assert.deepEqual(controller.socket.sent, [{ UpdateTimestamp: { time: storedTimestamp.time, heat_nr: heatNr } }]);
    assert.deepEqual(controller.errorToasts, []);
  }
});

test("timestamp mutation handlers ignore missing binding contexts", () => {
  const { controller } = connectedTimekeepingFixture();
  const confirmationsBefore = confirmations.length;
  const unbound = controlEvent({ value: "12" }, { getBindingContext: () => undefined });
  controller.onHeatChange(unbound);
  controller.onLoadHeats(unbound);
  controller.onDeleteTimestamp(unbound);
  controller.onRetryTimestamp(unbound);
  controller.onBibChange(unbound);
  assert.equal(confirmations.length, confirmationsBefore);
  assert.deepEqual(controller.socket.sent, []);
});

test("numeric bib input is finish-only and requires a saved timestamp and heat", () => {
  const source = readFileSync(new URL("../webapp/view/TimekeepingTimestrip.fragment.xml", import.meta.url), "utf8");
  assert.match(source, /value="\{timestrip>heat_nr\}"/);
  assert.doesNotMatch(source, /mode\s*:/);
  const { controller } = timekeepingFixture();
  assert.equal(controller.models.get("timestrip").bindingMode, "OneWay", "the model keeps heat editing one-way");
  assert.match(source, /<Text text="\{timestrip>bib\}" visible="\{= %\{timestrip>split\} === 'Start' \}" \/>/);
  const input = Array.from(source.matchAll(/<Input\b(?:[^>"']|"[^"]*"|'[^']*')*\/>/g), (match) => match[0]).find(
    (tag) => tag.includes('change=".onBibChange"')
  );
  assert.ok(input);
  for (const split of ["Start", "Finish"]) {
    for (const persisted of [false, true]) {
      for (const heat of [null, 0, 12]) {
        const evaluate = (attribute) => {
          const expression = input
            .match(new RegExp(`${attribute}="([^"]+)"`))[1]
            .slice(2, -1)
            .replaceAll("&amp;", "&")
            .replaceAll("%{timestrip>split}", "split")
            .replaceAll("%{timestrip>persisted}", "persisted")
            .replaceAll("%{timestrip>heat_nr}", "heat");
          return vm.runInNewContext(expression, { split, persisted, heat });
        };
        assert.equal(evaluate("visible"), split === "Finish");
        assert.equal(evaluate("enabled"), persisted && heat > 0);
      }
    }
  }
  assert.match(input, /type="Number"/);
  assert.match(input, /tooltip="\{i18n>timekeeping.enterBibHint\}"/);
  assert.doesNotMatch(input, /items=|loadItems=|selectedKey=/);
  assert.doesNotMatch(source, /onLoadHeatBoats|onSelectBoat|SelectDialog/);
  assert.match(source, /<ColumnListItem[\s\S]*?highlight=/);
  assert.match(source, /press="\.onDeleteTimestamp"/);
  assert.match(source, /enabled="\{timestrip>persisted\}"[\s\S]*?press="\.onDeleteTimestamp"/);
});

test("heat choice loading requests seeded heats for Start and started heats for Finish", () => {
  for (const split of ["Start", "Finish"]) {
    const { controller } = connectedTimekeepingFixture();
    const timestamp = { ...storedTimestamp, split };
    let resumed = 0;
    controller.onLoadHeats({
      getSource: () => ({
        getBindingContext: () => ({ getObject: () => timestamp }),
        getBinding: () => ({ resume: () => resumed++ })
      })
    });
    assert.deepEqual(controller.socket.sent, [split === "Start" ? "GetHeatsReadyToStart" : "GetHeatsStarted"]);
    assert.equal(resumed, 1);
    assert.equal(controller.models.get("timestrip").getData()[0].bib, 12);
  }
});

test("Start and Finish heat ComboBoxes require a connected WebSocket and persisted rows", () => {
  const source = readFileSync(new URL("../webapp/view/TimekeepingTimestrip.fragment.xml", import.meta.url), "utf8");
  const combos = Array.from(source.matchAll(/<ComboBox\b(?:[^>"']|"[^"]*"|'[^']*')*>/g), (match) => match[0]);
  assert.equal(combos.length, 2);
  for (const [index, split, model] of [
    [0, "Start", "heats"],
    [1, "Finish", "startedHeats"]
  ]) {
    assert.match(combos[index], new RegExp(`items="\\{path:'${model}>/',templateShareable:false\\}"`));
    assert.match(combos[index], /loadItems="\.onLoadHeats"/);
    assert.match(combos[index], /change="\.onHeatChange"/);
    const expression = combos[index]
      .match(/visible="([^"]+)"/)[1]
      .slice(2, -1)
      .replaceAll("%{timestrip>split}", "split");
    for (const actual of ["Start", "Finish"]) {
      assert.equal(vm.runInNewContext(expression, { split: actual }), actual === split);
    }
    const enabled = combos[index]
      .match(/enabled="([^"]+)"/)[1]
      .slice(2, -1)
      .replaceAll("&amp;", "&")
      .replaceAll("%{timestripPage>/connected}", "connected")
      .replaceAll("%{timestrip>persisted}", "persisted");
    for (const connected of [undefined, null, false, true]) {
      for (const persisted of [undefined, null, false, true]) {
        assert.equal(vm.runInNewContext(enabled, { connected, persisted }), connected === true && persisted === true);
      }
    }
  }
});

function bibFixture() {
  const fixture = connectedTimekeepingFixture();
  const { controller } = fixture;
  controller.models.get("timestrip").setData([{ ...storedTimestamp, split: "Finish" }]);
  const source = (time = storedTimestamp.time) => {
    const control = {
      time,
      value: "12",
      getBindingContext: () => ({
        getObject: () =>
          controller.models
            .get("timestrip")
            ?.getData()
            .find((row) => row.time === control.time)
      }),
      setValue: (value) => {
        control.value = value;
      }
    };
    return control;
  };
  return { ...fixture, source };
}

function bibChangeEvent(source, bib) {
  source.value = String(bib);
  return { getSource: () => source, getParameter: () => String(bib) };
}

test("entered bibs are sent directly without a lookup and stay acknowledged", () => {
  for (const [value, bib] of [
    ["0", 0],
    ["99", 99],
    ["256", 256],
    ["32767", 32767],
    ["0012", 12],
    [" 12 ", 12]
  ]) {
    const { controller, source } = bibFixture();
    const input = source();
    controller.onBibChange(bibChangeEvent(input, value));
    assert.deepEqual(controller.socket.sent, [
      {
        UpdateTimestamp: { time: storedTimestamp.time, heat_nr: 7, bib }
      }
    ]);
    assert.equal(controller.models.get("timestrip").getData()[0].bib, 12);
    assert.equal(input.value, "12");
    controller.socket.onmessage({
      data: JSON.stringify({ Timestamp: { timestamp: { ...storedTimestamp, split: "Finish", bib } } })
    });
    assert.equal(controller.models.get("timestrip").getData()[0].bib, bib);
    assert.deepEqual(controller.errorToasts, []);
  }
});

test("start, unconfirmed, and heatless timestamps cannot assign bibs", () => {
  const { controller, source } = bibFixture();
  for (const timestamp of [
    { ...storedTimestamp, split: "Start" },
    { ...storedTimestamp, split: "Finish", persisted: false },
    { ...storedTimestamp, split: "Finish", heat_nr: null },
    { ...storedTimestamp, split: "Finish", heat_nr: 0 }
  ]) {
    controller.models.get("timestrip").setData([timestamp]);
    const input = source();
    controller.onBibChange(bibChangeEvent(input, 256));
    assert.equal(input.value, "12");
  }
  assert.deepEqual(controller.socket.sent, []);
  assert.deepEqual(controller.errorToasts, Array(4).fill("timekeeping.selectHeatFirst"));
});

test("finish heat/bib editing stays acknowledged and a stale page cannot undo the entered bib", () => {
  const { controller, source } = bibFixture();
  controller.onHeatChange(timestampChangeEvent(controller, "12"));
  assert.deepEqual(controller.socket.sent.at(-1), { UpdateTimestamp: { time: storedTimestamp.time, heat_nr: 12 } });
  assert.equal(controller.models.get("timestrip").getData()[0].bib, 12);
  assert.equal(controller.models.get("timestrip").getData()[0].heat_nr, 7);
  controller.socket.onmessage({ data: JSON.stringify({ Error: { error: "Heat rejected" } }) });
  assert.equal(controller.models.get("timestrip").getData()[0].bib, 12);
  const updated = { ...storedTimestamp, split: "Finish", heat_nr: 12 };
  controller.socket.onmessage({ data: JSON.stringify({ Timestamp: { timestamp: updated } }) });
  assert.equal(controller.models.get("timestrip").getData()[0].bib, 12);
  controller.onRefreshButtonPress({});
  const input = source();
  controller.onBibChange(bibChangeEvent(input, 256));
  assert.deepEqual(controller.socket.sent.at(-1), {
    UpdateTimestamp: { time: storedTimestamp.time, heat_nr: 12, bib: 256 }
  });
  assert.equal(input.value, "12");
  controller.socket.onmessage({ data: JSON.stringify({ Timestamp: { timestamp: { ...updated, bib: 256 } } }) });
  respondTimestripPage(controller, [updated]);
  assert.equal(controller.models.get("timestrip").getData()[0].bib, 256);
});

test("bib input rejects empty, partial, fractional, negative, and out-of-range numbers", () => {
  for (const value of ["", " ", "12x", "12.5", "1e2", "-1", "32768", "Infinity", "NaN"]) {
    const { controller, source } = bibFixture();
    const input = source();
    controller.onBibChange(bibChangeEvent(input, value));
    assert.equal(input.value, "12", value);
    assert.deepEqual(controller.socket.sent, [], value);
    assert.deepEqual(controller.errorToasts, ["timekeeping.invalidBib"], value);
  }
});

test("offline, failed sends, and rejected bib updates keep the last confirmed value", () => {
  for (const failure of ["offline", "send", "server"]) {
    const { controller, source } = bibFixture();
    const socket = controller.socket;
    if (failure === "offline") controller.disconnect();
    else if (failure === "send")
      socket.send = () => {
        throw new Error("Synthetic send failure");
      };
    const input = source();
    controller.onBibChange(bibChangeEvent(input, 256));
    if (failure === "server") socket.onmessage({ data: JSON.stringify({ Error: { error: "Bib rejected" } }) });
    assert.equal(input.value, "12");
    assert.equal(controller.models.get("timestrip").getData()[0].bib, 12);
    assert.deepEqual(controller.errorToasts, [
      failure === "offline"
        ? "timekeeping.notConnected"
        : failure === "send"
          ? "timekeeping.sendFailed"
          : "Bib rejected"
    ]);
    assert.deepEqual(controller.infoToasts, []);
  }
});

test("assigning the same or a different heat preserves acknowledged bibs for Start and Finish rows", () => {
  for (const split of ["Start", "Finish"]) {
    for (const bib of [null, 0, 12, 32767]) {
      for (const heatNr of [7, 12]) {
        const { controller } = bibFixture();
        const timestamp = { ...storedTimestamp, split, bib };
        controller.models.get("timestrip").setData([timestamp]);
        controller.onHeatChange(timestampChangeEvent(controller, String(heatNr)));
        assert.deepEqual(controller.socket.sent, [{ UpdateTimestamp: { time: timestamp.time, heat_nr: heatNr } }]);
        assert.equal(controller.models.get("timestrip").getData()[0].bib, bib);
        controller.socket.onmessage({
          data: JSON.stringify({ Timestamp: { timestamp: { ...timestamp, heat_nr: heatNr } } })
        });
        assert.equal(controller.models.get("timestrip").getData()[0].heat_nr, heatNr);
        assert.equal(controller.models.get("timestrip").getData()[0].bib, bib);
      }
    }
  }
});

test("timestrip persistence uses row highlights with localized status text instead of a status column", () => {
  const source = readFileSync(new URL("../webapp/view/TimekeepingTimestrip.fragment.xml", import.meta.url), "utf8");
  const row = source.match(/<ColumnListItem\b(?:[^>"']|"[^"]*"|'[^']*')*>/)?.[0];
  assert.ok(row);
  assert.doesNotMatch(source, /i18n>common\.state/);
  assert.equal(Array.from(source.matchAll(/<Column\b/g)).length, 5);
  const statuses = Array.from(source.matchAll(/<ObjectStatus\b(?:[^>"']|"[^"]*"|'[^']*')*\/>/g), (match) => match[0]);
  assert.equal(statuses.length, 1, "only the Start/Finish icon and label remain as an ObjectStatus cell");
  assert.ok(statuses[0].includes("timestrip>split"));
  for (const locale of ["de", "en"]) {
    const bundle = readBundle(locale);
    for (const persisted of [false, true]) {
      const evaluate = (attribute) => {
        const binding = row.match(new RegExp(`\\b${attribute}="([^"]+)"`))?.[1];
        assert.ok(binding?.startsWith("{="), attribute);
        const expression = binding
          .slice(2, -1)
          .replaceAll("%{timestrip>persisted}", "persisted")
          .replace(/\$\{i18n>([\w.-]+)\}/g, (_, key) => JSON.stringify(bundle.getText(key)));
        return vm.runInNewContext(expression, { persisted });
      };
      assert.equal(evaluate("highlight"), persisted ? "Indication04" : "Indication03");
      assert.equal(
        evaluate("highlightText"),
        bundle.getText(persisted ? "common.persisted" : "timekeeping.notConfirmed")
      );
      assert.equal(evaluate("tooltip"), bundle.getText(persisted ? "common.persisted" : "timekeeping.unconfirmedHint"));
    }
  }
});

test("timestrip rows expose localized retry actions only for unconfirmed timestamps", () => {
  const source = readFileSync(new URL("../webapp/view/TimekeepingTimestrip.fragment.xml", import.meta.url), "utf8");
  const buttons = Array.from(source.matchAll(/<Button\b(?:[^>"']|"[^"]*"|'[^']*')*\/>/g), (match) => match[0]);
  const retry = buttons.find((button) => button.includes('press=".onRetryTimestamp"'));
  const remove = buttons.find((button) => button.includes('press=".onDeleteTimestamp"'));
  assert.ok(retry);
  assert.match(retry, /text="\{i18n>timekeeping\.retrySave\}"/);
  assert.match(retry, /tooltip="\{i18n>timekeeping\.retrySaveHint\}"/);
  assert.match(retry, /icon="sap-icon:\/\/save"/);
  const visible = retry.match(/visible="([^"]+)"/)?.[1];
  assert.ok(visible?.startsWith("{="));
  for (const persisted of [false, true]) {
    assert.equal(
      vm.runInNewContext(visible.slice(2, -1).replaceAll("%{timestrip>persisted}", "persisted"), { persisted }),
      !persisted
    );
  }
  assert.match(remove, /visible="\{timestrip>persisted\}"/);
  for (const locale of ["de", "en"]) {
    const bundle = readBundle(locale);
    assert.ok(bundle.getText("timekeeping.retrySave"));
    assert.ok(bundle.getText("timekeeping.retrySaveHint"));
  }
});

test("timekeeping capture buttons stay directly available in the page footer while connection status stays in the header", () => {
  const source = readFileSync(new URL("../webapp/view/Timekeeping.view.xml", import.meta.url), "utf8");
  const header = source.match(/<headerContent>([\s\S]*?)<\/headerContent>/)?.[1];
  const footer = source.match(/<footer>([\s\S]*?)<\/footer>/)?.[1];
  assert.ok(footer, "capture actions belong to the fixed Page footer");
  assert.match(footer, /<OverflowToolbar>/);
  assert.match(header, /id="timekeepingStatusButton"/);
  assert.doesNotMatch(header, /id="startButton"|id="finishButton"/);
  assert.doesNotMatch(source, /showFooter="false"|floatingFooter="true"/);
  const buttons = Array.from(
    footer.matchAll(/<Button\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/Button>/g),
    (match) => match[0]
  );
  assert.equal(buttons.length, 2);
  for (const [index, id, key, icon, type, handler] of [
    [0, "startButton", "common.start", "media-play", "Accept", "onStartButtonPress"],
    [1, "finishButton", "common.finish", "stop", "Reject", "onFinishButtonPress"]
  ]) {
    const button = buttons[index];
    assert.match(button, new RegExp(`id="${id}"`));
    assert.match(button, new RegExp(`text="\\{i18n>${key.replaceAll(".", "\\.")}\\}"`));
    assert.match(button, new RegExp(`icon="sap-icon://${icon}"`));
    assert.match(button, new RegExp(`type="${type}"`));
    assert.match(button, new RegExp(`press="\\.${handler}"`));
    assert.match(button, /<OverflowToolbarLayoutData priority="NeverOverflow" \/>/);
    assert.equal(source.match(new RegExp(`id="${id}"`, "g"))?.length, 1, "capture buttons are moved, not duplicated");
  }
});

test("timestrip start and finish labels have neutral icons matching the capture buttons in both locales", () => {
  const source = readFileSync(new URL("../webapp/view/TimekeepingTimestrip.fragment.xml", import.meta.url), "utf8");
  const view = readFileSync(new URL("../webapp/view/Timekeeping.view.xml", import.meta.url), "utf8");
  const status = Array.from(
    source.matchAll(/<ObjectStatus\b(?:[^>"']|"[^"]*"|'[^']*')*\/>/g),
    (match) => match[0]
  ).find((tag) => tag.includes("timestrip>split"));
  assert.ok(status, "the split cell displays both the icon and label");
  assert.match(status, /\bstate="None"/);
  assert.doesNotMatch(status, /\bactive="true"|timestrip>persisted/);
  assert.match(source, /width="6rem"[^>]*>\s*<Text text="\{i18n>common\.split\}"/);
  for (const locale of ["de", "en"]) {
    const bundle = readBundle(locale);
    for (const [split, buttonId, icon, key] of [
      ["Start", "startButton", "media-play", "common.start"],
      ["Finish", "finishButton", "stop", "common.finish"]
    ]) {
      const evaluate = (attribute) => {
        const binding = status.match(new RegExp(`\\b${attribute}="([^"]+)"`))?.[1];
        assert.ok(binding?.startsWith("{="), attribute);
        const expression = binding
          .slice(2, -1)
          .replaceAll("%{timestrip>split}", "split")
          .replace(/\$\{i18n>([\w.-]+)\}/g, (_, key) => JSON.stringify(bundle.getText(key)));
        return vm.runInNewContext(expression, { split });
      };
      assert.equal(evaluate("text"), bundle.getText(key));
      assert.equal(evaluate("icon"), `sap-icon://${icon}`);
      assert.match(view, new RegExp(`id="${buttonId}"\\s+text="[^"]+"\\s+icon="sap-icon://${icon}"`));
    }
  }
});

test("timekeeping row and both heat choice templates have explicit binding-owned lifetimes", () => {
  const source = readFileSync(new URL("../webapp/view/TimekeepingTimestrip.fragment.xml", import.meta.url), "utf8");
  const bindings = Array.from(source.matchAll(/\bitems="\{([^"}]+)\}"/g), (match) =>
    vm.runInNewContext(`({${match[1]}})`)
  );
  assert.deepEqual(
    bindings.map((binding) => binding.path),
    ["timestrip>/", "heats>/", "startedHeats>/"]
  );
  assert.ok(bindings.every((binding) => binding.templateShareable === false));
});

function captureKeyEvent(target, overrides = {}) {
  return {
    key: " ",
    target,
    repeat: false,
    defaultPrevented: false,
    ctrlKey: false,
    altKey: false,
    metaKey: false,
    shiftKey: false,
    isComposing: false,
    prevented: 0,
    stopped: 0,
    preventDefault() {
      this.prevented++;
      this.defaultPrevented = true;
    },
    stopPropagation() {
      this.stopped++;
    },
    ...overrides
  };
}

function dispatchKeyboardEvent(type, event, onTarget = () => {}) {
  const listeners = browserListeners.get(type) ?? [];
  const captures = browserCaptureListeners.get(type) ?? new Set();
  for (const listener of listeners) {
    if (captures.has(listener)) listener(event);
  }
  if (!event.stopped) onTarget(event);
  if (!event.stopped) {
    for (const listener of listeners) {
      if (!captures.has(listener)) listener(event);
    }
  }
}

test("Space cannot activate the focused Back button on keydown, auto-repeat, or keyup", () => {
  const { controller, root } = connectedTimekeepingFixture();
  const backButton = new FakeElement("button", {}, root);
  let navigations = 0;
  let pressedSpace = false;
  controller.component.getRouter = () => ({ navTo: () => navigations++ });
  controller.control.setGrowingThreshold = () => {};
  // Model UI5 Button's Space keydown/keyup activation, including its preventDefault on keydown.
  const onButtonKeyDown = (event) => {
    if (event.key === " ") {
      pressedSpace = true;
      event.preventDefault();
    }
    if (event.key === "Enter") controller.onNavBack();
  };
  const onButtonKeyUp = (event) => {
    if (event.key === " " && pressedSpace) {
      pressedSpace = false;
      controller.onNavBack();
    }
  };
  controller.onBeforeShow();
  try {
    const down = captureKeyEvent(backButton, { code: "Space" });
    dispatchKeyboardEvent("keydown", down, onButtonKeyDown);
    for (let index = 0; index < 4; index++) {
      dispatchKeyboardEvent("keydown", captureKeyEvent(backButton, { code: "Space", repeat: true }), onButtonKeyDown);
    }
    const up = captureKeyEvent(backButton, { code: "Space" });
    dispatchKeyboardEvent("keyup", up, onButtonKeyUp);
    assert.equal(navigations, 0, "capture must not invoke Back navigation");
    assert.equal(pressedSpace, false, "UI5's target handler must not see capture keys");
    assert.equal(controller.socket.sent.length, 1, "a held Space records exactly one finish");
    assert.equal(controller.socket.sent[0].AddTimestamp.split, "Finish");
    assert.equal(down.prevented, 1);
    assert.equal(up.prevented, 1);
    dispatchKeyboardEvent("keydown", captureKeyEvent(backButton, { key: "Enter", code: "Enter" }), onButtonKeyDown);
    assert.equal(navigations, 1, "explicit Enter activation of Back remains available");
  } finally {
    controller.onBeforeHide();
  }
});

test("Space and plus capture once per deliberate press, ignoring key auto-repeat", () => {
  for (const [key, split] of [
    [" ", "Finish"],
    ["+", "Start"]
  ]) {
    const { controller, root } = connectedTimekeepingFixture();
    const first = captureKeyEvent(root, { key, shiftKey: key === "+" });
    controller.keyListener(first);
    for (let index = 0; index < 4; index++) controller.keyListener(captureKeyEvent(root, { key, repeat: true }));
    assert.equal(controller.socket.sent.length, 1);
    assert.equal(controller.socket.sent[0].AddTimestamp.split, split);
    assert.equal(first.prevented, 1);
    assert.equal(first.stopped, 1);
  }
});

test("capture keys override focused non-editable timekeeping controls without activating them", () => {
  for (const key of ["+", " "]) {
    const { controller, root } = connectedTimekeepingFixture();
    root.attributes.tabindex = "0";
    const targets = [
      fakeBody,
      root,
      new FakeElement("span", {}, new FakeElement("button", {}, root)),
      new FakeElement("a", {}, root),
      new FakeElement("div", { tabindex: "0" }, root),
      ...["button", "row", "listitem", "tab", "option", "checkbox", "radio", "switch", "menuitem"].map(
        (role) => new FakeElement("span", {}, new FakeElement("div", { role }, root))
      )
    ];
    for (const target of targets) {
      for (const shiftKey of key === "+" ? [false, true] : [false]) {
        const before = controller.socket.sent.length;
        const event = captureKeyEvent(target, { key, shiftKey });
        controller.keyListener(event);
        assert.equal(controller.socket.sent.length, before + 1, "non-editable focus must not swallow capture keys");
        assert.equal(controller.socket.sent.at(-1).AddTimestamp.split, key === "+" ? "Start" : "Finish");
        assert.equal(event.prevented, 1);
        const up = captureKeyEvent(target, { key, shiftKey });
        controller.keyUpListener(up);
        assert.equal(up.prevented, 1, "release must not activate the focused control either");
      }
    }
  }
});

test("both capture shortcuts leave text editing and its nested elements alone", () => {
  for (const key of [" ", "+"]) {
    const { controller, root } = connectedTimekeepingFixture();
    const editors = [
      ...["input", "textarea", "select"].map((tag) => new FakeElement(tag, {}, root)),
      new FakeElement("div", { contenteditable: "true" }, root),
      new FakeElement("div", { contenteditable: "" }, root),
      ...["textbox", "combobox", "spinbutton", "dialog"].map((role) => new FakeElement("div", { role }, root))
    ];
    for (const editor of editors) {
      const event = captureKeyEvent(new FakeElement("span", {}, editor), { key });
      controller.keyListener(event);
      assert.equal(event.prevented, 0);
      assert.equal(event.stopped, 0);
      const up = captureKeyEvent(event.target, { key });
      controller.keyUpListener(up);
      assert.equal(up.prevented, 0, "an editor's ordinary key release remains unhandled");
    }
    assert.deepEqual(controller.socket.sent, []);
    assert.equal(controller.unconfirmedCaptures.size, 0);
  }
});

test("open dialogs and popovers block capture even if a key event targets the page background", () => {
  const { controller, root } = connectedTimekeepingFixture();
  for (const popup of ["dialog", "popover"]) {
    popupState[popup] = true;
    for (const key of [" ", "+"]) {
      const event = captureKeyEvent(root, { key });
      controller.keyListener(event);
      assert.equal(event.prevented, 0);
    }
    popupState[popup] = false;
  }
  assert.deepEqual(controller.socket.sent, []);
});

test("start and finish shortcuts remain active while a timestamp success toast is visible", () => {
  const { controller, root } = connectedTimekeepingFixture();
  controller.keyListener(captureKeyEvent(root, { key: "+" }));
  const capture = controller.models.get("timestrip").getData()[0];
  controller.socket.onmessage({ data: JSON.stringify({ Timestamp: { timestamp: { ...capture, persisted: true } } }) });
  assert.equal(popupState.toast, true, "UI5 registers the acknowledgement toast as a popup, not a Control");
  for (const key of ["+", " ", "+", " "]) {
    const before = controller.socket.sent.length;
    controller.keyListener(captureKeyEvent(root, { key }));
    assert.equal(controller.socket.sent.length, before + 1, "a visible toast must not swallow capture presses");
    assert.equal(controller.socket.sent.at(-1).AddTimestamp.split, key === "+" ? "Start" : "Finish");
  }
});

test("error toasts do not block captures, but actual dialogs and popovers still do", () => {
  const { controller, root } = connectedTimekeepingFixture();
  controller.socket.onmessage({ data: JSON.stringify({ Error: { error: "Persistence rejected" } }) });
  assert.equal(popupState.toast, true);
  for (const key of ["+", " "]) {
    const before = controller.socket.sent.length;
    controller.keyListener(captureKeyEvent(root, { key }));
    assert.equal(controller.socket.sent.length, before + 1);
  }
  const before = controller.socket.sent.length;
  for (const popup of ["dialog", "popover"]) {
    popupState[popup] = true;
    for (const key of ["+", " "]) controller.keyListener(captureKeyEvent(root, { key }));
    assert.equal(
      controller.socket.sent.length,
      before,
      "toast exceptions must not bypass interactive popup protection"
    );
    popupState[popup] = false;
  }
});

test("focused capture buttons retain Enter activation without an additional global shortcut capture", () => {
  for (const handler of ["onStartButtonPress", "onFinishButtonPress"]) {
    const { controller, root } = connectedTimekeepingFixture();
    const button = new FakeElement("button", {}, root);
    controller.keyListener(captureKeyEvent(button, { key: "Enter", code: "Enter" }));
    assert.deepEqual(controller.socket.sent, [], "Enter remains a normal button activation key");
    controller[handler](); // The button's normal press event remains the only capture source for Enter or a click.
    assert.equal(controller.socket.sent.length, 1);
  }
});

test("capture key release is consumed by physical key even if Shift or focus changes", () => {
  const { controller, root } = connectedTimekeepingFixture();
  controller.keyListener(captureKeyEvent(root, { key: "+", code: "Equal", shiftKey: true }));
  const up = captureKeyEvent(new FakeElement("button", {}, root), { key: "=", code: "Equal" });
  controller.keyUpListener(up);
  assert.equal(up.prevented, 1);
  assert.equal(up.stopped, 1);
  assert.equal(controller.captureKeysDown.size, 0);
  assert.equal(controller.socket.sent.length, 1, "releases do not capture another timestamp");
});

test("handled events, composition, modifiers, unrelated keys, and targets outside timekeeping do not capture", () => {
  const { controller, root } = connectedTimekeepingFixture();
  for (const overrides of [
    { defaultPrevented: true },
    { isComposing: true },
    { ctrlKey: true },
    { altKey: true },
    { metaKey: true },
    { shiftKey: true },
    { key: "Enter" },
    { key: "a" },
    { target: new FakeElement("div", {}, fakeBody) }
  ]) {
    const event = captureKeyEvent(root, overrides);
    controller.keyListener(event);
    assert.equal(event.prevented, 0);
  }
  assert.deepEqual(controller.socket.sent, []);
});

test("shortcut listeners follow timekeeping visibility and remain detached after hiding", () => {
  const { controller, root } = connectedTimekeepingFixture();
  controller.onBeforeShow();
  assert.ok(browserListeners.get("keydown").has(controller.keyListener));
  assert.ok(browserCaptureListeners.get("keydown").has(controller.keyListener));
  assert.ok(browserCaptureListeners.get("keyup").has(controller.keyUpListener));
  controller.captureKeysDown.add("Space");
  controller.onBeforeHide();
  assert.equal(browserListeners.get("keydown").has(controller.keyListener), false);
  assert.equal(browserListeners.get("keyup").has(controller.keyUpListener), false);
  assert.equal(controller.captureKeysDown.size, 0);
  const event = captureKeyEvent(root);
  for (const listener of browserListeners.get("keydown")) listener(event);
  assert.equal(controller.unconfirmedCaptures.size, 0);
});

function monitoringFixture() {
  const controller = new (loadController("Monitoring"))();
  const icons = [];
  const enabled = [];
  controller.control.setIcon = (icon) => icons.push(icon);
  controller.control.setEnabled = (value) => enabled.push(value);
  controller.onInit();
  controller.routes.get(Routes.Monitoring)({});
  return { controller, icons, enabled };
}

test("monitoring status helper maps connecting, connected, and disconnected states without resetting pull feedback", () => {
  const { controller, icons, enabled } = monitoringFixture();
  const control = new FakePullToRefresh();
  controller.refreshControl = control;
  for (const [state, available, icon] of [
    ["connecting", false, "sap-icon://disconnected"],
    ["connected", true, "sap-icon://connected"],
    ["disconnected", true, "sap-icon://disconnected"]
  ]) {
    controller.updateConnectionStatus(state);
    assert.equal(enabled.at(-1), available);
    assert.equal(icons.at(-1), icon);
    assert.equal(control.hidden, 0, "status updates do not own indicator cleanup");
    assert.equal(controller.refreshControl, control);
  }
  controller.statusButton = undefined;
  assert.doesNotThrow(() => controller.updateConnectionStatus("disconnected"));
  controller.onBeforeHide();
  assert.equal(control.hidden, 1);
});

test("monitoring pull-to-refresh establishes or replaces the socket and waits for it to open", () => {
  for (const state of ["disconnected", "connecting", "connected"]) {
    const { controller, icons, enabled } = monitoringFixture();
    const previous = controller.socket;
    if (state === "disconnected") controller.disconnect();
    if (state === "connected") {
      previous.readyState = FakeWebSocket.OPEN;
      previous.onopen({});
    }
    const metrics = [{ name: "previous metrics", value: 1, group: "7" }];
    controller.models.get("monitoring").setData(metrics);
    const control = new FakePullToRefresh();
    assert.equal(controller.onPullToRefresh(controlEvent({}, control)), undefined);
    const socket = controller.socket;
    assert.notEqual(socket, previous);
    assert.equal(socket.url, "wss://test.invalid/api/monitoring");
    assert.equal(previous.closeCalls, 1);
    assert.equal(enabled.at(-1), false);
    assert.equal(icons.at(-1), "sap-icon://disconnected");
    assert.equal(control.hidden, 0, "do not reset the pull indicator at connection dispatch");
    assert.equal(controller.models.get("monitoring").getData(), metrics);
    socket.readyState = FakeWebSocket.OPEN;
    socket.onopen({});
    assert.equal(control.hidden, 1);
    assert.equal(controller.refreshControl, undefined);
    assert.equal(enabled.at(-1), true);
    assert.equal(icons.at(-1), "sap-icon://connected");
    socket.onmessage({ data: JSON.stringify({ Update: { monitoring: { sys: { uptime: { secs: 123 } } } } }) });
    assert.equal(controller.models.get("monitoring").getData()[0].value, "2m 3s");
    controller.onBeforeHide();
    assert.equal(control.hidden, 1);
  }
});

for (const outcome of ["close", "error"]) {
  test(`monitoring pull-to-refresh resets on connection ${outcome} and permits another attempt`, () => {
    const { controller, icons, enabled } = monitoringFixture();
    const control = new FakePullToRefresh();
    controller.onPullToRefresh(controlEvent({}, control));
    const socket = controller.socket;
    const close = socket.onclose;
    if (outcome === "error") socket.onerror({});
    else close({});
    assert.equal(controller.socket, undefined);
    assert.equal(controller.refreshControl, undefined);
    assert.equal(control.hidden, 1);
    assert.equal(enabled.at(-1), true);
    assert.equal(icons.at(-1), "sap-icon://disconnected");
    close({});
    assert.equal(control.hidden, 1, "a later close must not reset a finished indicator twice");
    const retryControl = new FakePullToRefresh();
    controller.onPullToRefresh(controlEvent({}, retryControl));
    assert.notEqual(controller.socket, socket);
    assert.equal(retryControl.hidden, 0);
    controller.socket.onopen({});
    assert.equal(retryControl.hidden, 1);
    controller.onBeforeHide();
  });
}

test("obsolete monitoring callbacks cannot complete a replacement pull refresh or change its status", () => {
  const { controller, icons, enabled } = monitoringFixture();
  const firstControl = new FakePullToRefresh();
  controller.onPullToRefresh(controlEvent({}, firstControl));
  const previous = controller.socket;
  const queued = {
    open: previous.onopen,
    close: previous.onclose,
    error: previous.onerror,
    message: previous.onmessage
  };
  const metrics = [{ name: "current metrics", value: 1, group: "7" }];
  controller.models.get("monitoring").setData(metrics);
  const control = new FakePullToRefresh();
  controller.onPullToRefresh(controlEvent({}, control));
  const socket = controller.socket;
  const iconUpdates = icons.length;
  const enabledUpdates = enabled.length;
  assert.equal(firstControl.hidden, 1, "the replaced attempt's indicator is reset");
  queued.open({});
  queued.close({});
  queued.error({});
  queued.message({ data: "obsolete malformed JSON" });
  assert.equal(controller.socket, socket);
  assert.equal(controller.refreshControl, control);
  assert.equal(control.hidden, 0);
  assert.equal(icons.length, iconUpdates);
  assert.equal(enabled.length, enabledUpdates);
  assert.equal(controller.models.get("monitoring").getData(), metrics);
  socket.onopen({});
  assert.equal(control.hidden, 1);
  controller.onBeforeHide();
});

test("monitoring view cleanup and button/route reconnection reset a pending pull indicator", () => {
  for (const action of ["hide", "destroy", "button", "route"]) {
    const { controller } = monitoringFixture();
    const control = new FakePullToRefresh();
    controller.onPullToRefresh(controlEvent({}, control));
    const previous = controller.socket;
    const open = previous.onopen;
    if (action === "hide") controller.onBeforeHide();
    if (action === "destroy") controller.onExit();
    if (action === "button") controller.onStatusButtonPress();
    if (action === "route") controller.routes.get(Routes.Monitoring)({});
    assert.equal(previous.closeCalls, 1);
    assert.equal(control.hidden, 1);
    assert.equal(controller.refreshControl, undefined);
    open({});
    assert.equal(control.hidden, 1);
    controller.onBeforeHide();
  }
});

test("monitoring socket-construction failure resets pull feedback and restores reconnect", () => {
  const { controller, icons, enabled } = monitoringFixture();
  const previous = controller.socket;
  const control = new FakePullToRefresh();
  const error = new Error("Synthetic WebSocket construction failure");
  FakeWebSocket.creationError = error;
  try {
    assert.doesNotThrow(() => controller.onPullToRefresh(controlEvent({}, control)));
    assert.equal(controller.socket, undefined);
    assert.equal(previous.closeCalls, 1);
    assert.equal(controller.refreshControl, undefined);
    assert.equal(control.hidden, 1);
    assert.equal(enabled.at(-1), true);
    assert.equal(icons.at(-1), "sap-icon://disconnected");
    assert.ok(
      errors.some(([context, value]) => context === "Failed to establish Monitoring WebSocket" && value === error)
    );
  } finally {
    FakeWebSocket.creationError = undefined;
  }
  const retryControl = new FakePullToRefresh();
  controller.onPullToRefresh(controlEvent({}, retryControl));
  assert.ok(controller.socket);
  controller.socket.onopen({});
  assert.equal(retryControl.hidden, 1);
  controller.onBeforeHide();
});

test("monitoring reconnect invalidates and detaches the previous socket before closing it", () => {
  const { controller } = monitoringFixture();
  const previous = controller.socket;
  previous.readyState = FakeWebSocket.OPEN;
  previous.onopen({});
  const close = previous.close.bind(previous);
  previous.close = () => {
    assert.equal(controller.socket, undefined);
    for (const handler of ["onopen", "onclose", "onmessage", "onerror"]) assert.equal(previous[handler], null);
    close();
  };
  controller.onStatusButtonPress();
  assert.notEqual(controller.socket, previous);
  assert.equal(previous.closeCalls, 1);
});

test("old monitoring callbacks cannot alter metrics or re-enable a replacement connection's button", () => {
  const { controller, icons, enabled } = monitoringFixture();
  const previous = controller.socket;
  previous.readyState = FakeWebSocket.OPEN;
  previous.onopen({});
  const queued = { open: previous.onopen, close: previous.onclose, message: previous.onmessage };
  const currentData = [{ name: "current", value: 1, group: "7" }];
  controller.models.get("monitoring").setData(currentData);
  controller.onStatusButtonPress();
  const current = controller.socket;
  const iconUpdates = icons.length;
  const enabledUpdates = enabled.length;

  queued.open({});
  queued.close({});
  queued.message({ data: JSON.stringify({ Update: { monitoring: { sys: { uptime: { secs: 99 } } } } }) });
  assert.doesNotThrow(() => queued.message({ data: "obsolete malformed JSON" }));
  assert.equal(controller.socket, current);
  assert.equal(controller.models.get("monitoring").getData(), currentData);
  assert.equal(icons.length, iconUpdates);
  assert.equal(enabled.length, enabledUpdates);
  assert.equal(enabled.at(-1), false);
  assert.equal(icons.at(-1), "sap-icon://disconnected");

  current.readyState = FakeWebSocket.OPEN;
  current.onopen({});
  queued.close({});
  assert.equal(enabled.at(-1), true);
  assert.equal(icons.at(-1), "sap-icon://connected");
});

test("hiding monitoring closes its socket and makes previously queued callbacks harmless", () => {
  const { controller, icons, enabled } = monitoringFixture();
  const socket = controller.socket;
  const queued = { open: socket.onopen, close: socket.onclose, message: socket.onmessage };
  const currentData = controller.models.get("monitoring").getData();
  controller.onBeforeHide();
  const iconUpdates = icons.length;
  const enabledUpdates = enabled.length;
  assert.equal(controller.socket, undefined);
  assert.equal(socket.closeCalls, 1);
  queued.open({});
  queued.close({});
  queued.message({ data: JSON.stringify({ Update: { monitoring: { sys: { uptime: { secs: 99 } } } } }) });
  assert.equal(controller.models.get("monitoring").getData(), currentData);
  assert.equal(icons.length, iconUpdates);
  assert.equal(enabled.length, enabledUpdates);
  controller.disconnect();
  assert.equal(socket.closeCalls, 1);
});

test("destroying monitoring closes its socket without requiring an abstract base onExit implementation", () => {
  const { controller } = monitoringFixture();
  const socket = controller.socket;
  assert.equal(controller.onExit(), undefined);
  assert.equal(controller.socket, undefined);
  assert.equal(socket.closeCalls, 1);
  for (const handler of ["onopen", "onclose", "onmessage", "onerror"]) assert.equal(socket[handler], null);
});

test("the active monitoring socket retains connection status and metric formatting", () => {
  const { controller, icons, enabled } = monitoringFixture();
  const socket = controller.socket;
  assert.equal(socket.url, "wss://test.invalid/api/monitoring");
  assert.equal(enabled.at(-1), false);
  assert.equal(icons.at(-1), "sap-icon://disconnected");
  socket.readyState = FakeWebSocket.OPEN;
  socket.onopen({});
  assert.equal(enabled.at(-1), true);
  assert.equal(icons.at(-1), "sap-icon://connected");
  socket.onmessage({
    data: JSON.stringify({
      Update: {
        monitoring: {
          db: { caches: { accesses: 10, hits: 7, misses: 3, entries: 1, hitRate: 70 } },
          app: { memCurrent: 2048, memMax: 4096 },
          sys: { uptime: { secs: 123 } }
        }
      }
    })
  });
  const rows = controller.models.get("monitoring").getData();
  assert.equal(rows.find((row) => row.name === "monitoring.caches.hitRate").value, "70.0 %");
  assert.equal(rows.find((row) => row.name === "monitoring.app.mem_current").value, "2.0 KiB");
  assert.equal(rows.find((row) => row.name === "monitoring.sys.uptime").value, "2m 3s");
  const message = socket.onmessage;
  socket.readyState = FakeWebSocket.CLOSED;
  socket.onclose({});
  assert.equal(controller.socket, undefined);
  assert.equal(enabled.at(-1), true);
  assert.equal(icons.at(-1), "sap-icon://disconnected");
  message({ data: JSON.stringify({ Update: { monitoring: {} } }) });
  assert.equal(controller.models.get("monitoring").getData(), rows);
});

test("real base-table cleanup tolerates UI5's absent abstract onExit hook", () => {
  const controller = new (loadController("BaseTable"))();
  assert.equal(controller.onExit(), undefined);

  const original = BaseController.prototype.onExit;
  const cleaned = [];
  BaseController.prototype.onExit = function () {
    cleaned.push(this);
  };
  try {
    assert.equal(controller.onExit(), undefined);
    const { controller: monitoring } = monitoringFixture();
    assert.equal(monitoring.onExit(), undefined);
    assert.deepEqual(cleaned, [controller, monitoring], "implemented base cleanup must still run");
  } finally {
    if (original === undefined) delete BaseController.prototype.onExit;
    else BaseController.prototype.onExit = original;
  }
});

for (const [name, channel] of [
  ["RaceDetails", "race"],
  ["HeatDetails", "heat"]
]) {
  test(`${name} destruction reuses hide cleanup without breaking cached navigation`, async () => {
    const controller = new (loadController(name))();
    const bus = new FakeEventBus();
    let loads = 0;
    controller.component.getEventBus = () => bus;
    controller[name === "RaceDetails" ? "loadRaceModel" : "loadHeatModel"] = async () => {
      loads++;
      return true;
    };
    controller.onInit();
    controller.onBeforeShow();
    assert.ok(browserListeners.get("keydown").has(controller.keyListener));
    bus.publish(channel, "itemChanged", {});
    assert.equal(loads, 1);
    controller.keyListener({ key: "ArrowRight" });
    assert.equal(bus.published.at(-1).event, "next");
    controller.onBeforeHide();
    assert.equal(browserListeners.get("keydown").has(controller.keyListener), false);
    assert.equal(bus.subscriptions.length, 0);
    controller.onBeforeShow();
    bus.publish(channel, "itemChanged", {});
    assert.equal(loads, 2);
    assert.equal(bus.subscriptions.length, 1);
    const previous = BaseController.prototype.onExit;
    let calls = 0;
    BaseController.prototype.onExit = () => {
      calls++;
    };
    try {
      controller.onExit();
      assert.equal(calls, 1);
    } finally {
      if (previous) BaseController.prototype.onExit = previous;
      else delete BaseController.prototype.onExit;
    }
    assert.equal(bus.subscriptions.length, 0);
    assert.equal(browserListeners.get("keydown").has(controller.keyListener), false);
    bus.publish(channel, "itemChanged", {});
    assert.equal(loads, 2);
    controller.onExit(); // Cleanup is also safe after hide or a previous cleanup, without an abstract base hook.
    await setImmediate();
  });
}

function loadComponent(options = {}) {
  class ResourceBundle {}
  const bundle = options.bundle ?? new ResourceBundle();
  class UIComponent {
    models = new Map();
    init() {}
    getModel(name) {
      return name === "i18n" ? { getResourceBundle: () => bundle } : this.models.get(name);
    }
    setModel(model, name) {
      this.models.set(name, model);
      return this;
    }
    getRouter() {
      return { initialize: () => options.onInitialize?.(this) };
    }
    exit() {
      this.baseExitCalls = (this.baseExitCalls ?? 0) + 1;
    }
  }
  const module = { exports: {} };
  const filename = new URL("../webapp/Component.ts", import.meta.url);
  const output = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }
  }).outputText;
  vm.runInNewContext(
    output,
    {
      module,
      exports: module.exports,
      require: (id) => {
        if (id === "sap/ui/core/UIComponent") return UIComponent;
        if (id === "sap/base/i18n/ResourceBundle") return ResourceBundle;
        if (id === "sap/ui/model/json/JSONModel") {
          return class extends JSONModel {
            async loadData(url) {
              this.setData(await options.loadData(url));
            }
          };
        }
        if (id === "sap/ui/Device") return { support: { touch: false }, system: { phone: options.phone ?? false } };
        if (id === "sap/ui/core/IconPool") return { registerFont() {} };
        if (id === "./model/ModelNames") return modelNamesModule;
        if (id === "./model/Formatter") return { init: (bundle) => options.onFormatterInit?.(bundle) };
        throw new Error(`Unmocked component dependency: ${id}`);
      },
      sap: { ui: { require: { toUrl: (path) => path } } },
      addEventListener: addBrowserListener,
      removeEventListener: removeBrowserListener,
      console: { error: (...args) => errors.push(args), debug() {} }
    },
    { filename: filename.pathname }
  );
  return module.exports.default;
}

test("shared model names retain their values without component/detail imports of table controllers", () => {
  assert.deepEqual(
    { ...ModelNames },
    {
      Identity: "identity",
      Device: "device",
      ColumnWidths: "columnWidths",
      TableSettings: "tableSettings",
      Regatta: "regatta",
      Filters: "filters",
      Race: "race",
      RaceNavigation: "raceNav",
      Heat: "heat",
      HeatNavigation: "heatNav"
    }
  );
  for (const file of [
    "Component.ts",
    ...["RaceDetails", "HeatDetails", "AthleteDetails", "ClubDetails"].map((name) => `controller/${name}.controller.ts`)
  ]) {
    const source = readFileSync(new URL(`../webapp/${file}`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /import[^;]*(?:RacesTable|HeatsTable)\.controller/);
  }
  for (const [view, model, nav] of [
    ["RaceDetails", "race", "raceNav"],
    ["HeatDetails", "heat", "heatNav"]
  ]) {
    const source = readFileSync(new URL(`../webapp/view/${view}.view.xml`, import.meta.url), "utf8");
    assert.ok(source.includes(`${model}>`));
    assert.ok(source.includes(`${nav}>`));
  }
});

test("shared column widths are one-way, available before routing, and independent per component", async () => {
  const expected = {
    bib: "3rem",
    lane: "4rem",
    distance: "6rem",
    state: "5rem",
    clubShortname: "14rem",
    clubAbbreviation: "8rem",
    race: "10rem"
  };
  const initialized = [];
  const Component = loadComponent({
    onInitialize(component) {
      initialized.push(component.getModel(ModelNames.ColumnWidths));
    }
  });
  const first = new Component();
  const second = new Component();
  first.bootstrap = second.bootstrap = async () => {};
  first.init();
  second.init();
  const firstModel = first.getModel(ModelNames.ColumnWidths);
  const secondModel = second.getModel(ModelNames.ColumnWidths);
  // Await routing before assertions so a failure cannot leave throwing callbacks after the test ends.
  await setImmediate();
  assert.equal(initialized.length, 2);
  assert.equal(initialized[0], firstModel);
  assert.equal(initialized[1], secondModel);
  for (const model of initialized) {
    assert.ok(model instanceof JSONModel);
    assert.equal(model.bindingMode, "OneWay");
    assert.deepEqual({ ...model.getData() }, expected);
  }
  assert.notEqual(firstModel.getData(), secondModel.getData());
});

test("fixed display columns use shared widths while editable and multi-bib columns keep their sizes", () => {
  const presets = { club: "clubShortname", clubRegistration: "clubShortname", abbreviation: "clubAbbreviation" };
  for (const [file, fields] of [
    ["RacesTable.view.xml", ["distance", "state"]],
    ["HeatsTable.fragment.xml", ["distance", "state"]],
    ["RaceDetails.view.xml", ["bib", "clubRegistration"]],
    ["ClubDetails.view.xml", ["race", "clubRegistration"]],
    ["AthleteDetails.view.xml", ["race", "clubRegistration"]],
    ["AthletesTable.view.xml", ["club"]],
    ["ClubsTable.view.xml", ["abbreviation"]],
    ["ScoringTable.view.xml", ["abbreviation"]],
    ["HeatDetails.view.xml", ["bib", "lane"]],
    ["ScheduleTable.view.xml", ["distance"]],
    ["TimekeepingAquarius.fragment.xml", ["state"]]
  ]) {
    const source = readFileSync(new URL(`../webapp/view/${file}`, import.meta.url), "utf8").replace(
      /<!--[\s\S]*?-->/g,
      ""
    );
    const columns = source.match(/<Column\b[\s\S]*?<\/Column>/g) ?? [];
    for (const field of fields) {
      const matches = columns.filter((column) => column.includes(`text="{i18n>common.${field}}"`));
      assert.equal(matches.length, 1, `${file}: ${field}`);
      const preset = presets[field] ?? field;
      assert.equal(matches[0].match(/\bwidth="([^"]*)"/)?.[1], `{columnWidths>/${preset}}`, `${file}: ${field}`);
    }
  }
  for (const [file, width] of [
    ["TimekeepingTimestrip.fragment.xml", "4rem"],
    ["Problems.view.xml", "8rem"]
  ]) {
    const source = readFileSync(new URL(`../webapp/view/${file}`, import.meta.url), "utf8");
    const column = source
      .match(/<Column\b[\s\S]*?<\/Column>/g)
      .find((column) => column.includes('text="{i18n>common.bib}"'));
    assert.equal(column.match(/\bwidth="([^"]*)"/)?.[1], width, file);
  }
});

test("column autoPopinWidth literals are unitless numbers rather than CSS sizes", () => {
  const directory = new URL("../webapp/view/", import.meta.url);
  let checked = 0;
  for (const file of readdirSync(directory).filter((name) => name.endsWith(".xml"))) {
    const source = readFileSync(new URL(file, directory), "utf8").replace(/<!--[\s\S]*?-->/g, "");
    for (const [, value] of source.matchAll(/\bautoPopinWidth="([^"]*)"/g)) {
      assert.ok(
        value.trim() && Number.isFinite(Number(value)),
        `${file}: autoPopinWidth="${value}" must be a unitless number`
      );
      checked++;
    }
  }
  assert.ok(checked > 0, "expected auto pop-in width declarations to be checked");
});

test("component JSON model access accepts supported names and preserves its existing missing-model fallback", () => {
  const controller = new BaseController();
  const models = new Map(Object.values(ModelNames).map((name) => [name, new JSONModel({ name })]));
  controller.component.getModel = (name) => models.get(name);
  for (const name of Object.values(ModelNames)) assert.equal(controller.getComponentJSONModel(name), models.get(name));
  models.delete(ModelNames.Filters);
  const fallback = controller.getComponentJSONModel(ModelNames.Filters);
  assert.ok(fallback instanceof JSONModel);
  assert.deepEqual(fallback.getData(), {});
  assert.equal(models.has(ModelNames.Filters), false, "the fallback remains unattached");
});

test("shared UI types do not redefine or re-export generated communication contracts", () => {
  const source = ts.createSourceFile(
    "Types.ts",
    readFileSync(new URL("../webapp/model/Types.ts", import.meta.url), "utf8"),
    ts.ScriptTarget.Latest,
    true
  );
  const declarations = source.statements.filter(
    (statement) =>
      ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement) || ts.isEnumDeclaration(statement)
  );
  assert.deepEqual(
    declarations.map((statement) => statement.name.text).sort(),
    [
      "NavigationData",
      "NotificationDraft",
      "IdRouteArguments",
      "TableGroup",
      "MetricRow",
      "ClubConflictRow",
      "RaceState",
      "HeatState",
      "GroupValue"
    ].sort()
  );
  assert.equal(source.statements.some(ts.isExportDeclaration), false);
  assert.equal(
    source.statements.some(
      (statement) => ts.isImportDeclaration(statement) && statement.moduleSpecifier.text.startsWith("./generated/")
    ),
    false
  );
});

test("formatter domain imports come directly from generated contracts and remain type-only", () => {
  const text = readFileSync(new URL("../webapp/model/Formatter.ts", import.meta.url), "utf8");
  const source = ts.createSourceFile("Formatter.ts", text, ts.ScriptTarget.Latest, true);
  const generatedImports = source.statements.filter(
    (statement) => ts.isImportDeclaration(statement) && statement.moduleSpecifier.text.startsWith("./generated/")
  );
  assert.ok(generatedImports.length > 0);
  for (const statement of generatedImports) {
    assert.equal(statement.importClause.isTypeOnly, true, statement.moduleSpecifier.text);
  }
  const { outputText } = ts.transpileModule(text, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  });
  assert.doesNotMatch(outputText, /require\(["']\.\/generated\//);
});

test("new shared helpers document every argument and return value", () => {
  for (const [file, names] of [
    ["controller/Base.controller.ts", ["navBackFromSelection", "handleListNavigationKey", "getGroup"]],
    [
      "controller/BaseTable.controller.ts",
      ["initializeFilterDialog", "openFilterDialog", "clearFilterDialog", "openSortDialog"]
    ],
    ["controller/Notifications.controller.ts", ["notificationPayload", "mutateNotification"]],
    ["model/Filters.ts", ["createTextSearchFilters"]]
  ]) {
    const source = ts.createSourceFile(
      file,
      readFileSync(new URL(`../webapp/${file}`, import.meta.url), "utf8"),
      ts.ScriptTarget.Latest,
      true
    );
    const found = new Set();
    const visit = (node) => {
      if (
        (ts.isMethodDeclaration(node) || ts.isFunctionDeclaration(node)) &&
        names.includes(node.name?.getText(source))
      ) {
        const name = node.name.getText(source);
        found.add(name);
        const docs = node.jsDoc ?? [];
        assert.ok(
          docs.some((doc) => doc.comment),
          `${file}:${name} needs a description`
        );
        const tags = docs.flatMap((doc) => Array.from(doc.tags ?? []));
        for (const parameter of node.parameters) {
          assert.ok(
            tags.some(
              (tag) =>
                tag.kind === ts.SyntaxKind.JSDocParameterTag &&
                tag.name.getText(source) === parameter.name.getText(source) &&
                tag.comment
            ),
            `${file}:${name} parameter ${parameter.name.getText(source)}`
          );
        }
        assert.ok(
          tags.some((tag) => tag.kind === ts.SyntaxKind.JSDocReturnTag && tag.comment),
          `${file}:${name} return value`
        );
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    assert.deepEqual([...found].sort(), [...names].sort());
  }
});

test("strict compiler checks are enabled and both frontend builds require type checking", () => {
  const config = ts.readConfigFile(new URL("../tsconfig.json", import.meta.url).pathname, ts.sys.readFile);
  assert.equal(config.error, undefined);
  for (const flag of [
    "noImplicitReturns",
    "noFallthroughCasesInSwitch",
    "noUnusedLocals",
    "noUnusedParameters",
    "noUncheckedSideEffectImports",
    "noPropertyAccessFromIndexSignature",
    "noUncheckedIndexedAccess",
    "noImplicitOverride",
    "strictPropertyInitialization",
    "exactOptionalPropertyTypes"
  ]) {
    assert.equal(config.config.compilerOptions[flag], true, flag);
  }
  assert.equal(config.config.compilerOptions.strict, true);
  // Strict mode and TypeScript 6 interop defaults replace these schema-deprecated options.
  for (const flag of ["alwaysStrict", "allowSyntheticDefaultImports"]) {
    assert.equal(Object.hasOwn(config.config.compilerOptions, flag), false, flag);
  }
  const { scripts } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  for (const name of ["build", "build:opt"]) {
    assert.ok(scripts[name].startsWith("npm run generate:types && npm run ts-typecheck && ui5 build"), name);
  }
  assert.match(scripts["build:opt"], /self-contained/);
});

test("all five type-aware unsafe rules are errors and detect untyped model usage", async () => {
  const eslint = new ESLint({ cwd: new URL("../", import.meta.url).pathname });
  const filePath = new URL("../webapp/Component.ts", import.meta.url).pathname;
  const rules = [
    "no-unsafe-assignment",
    "no-unsafe-member-access",
    "no-unsafe-call",
    "no-unsafe-return",
    "no-unsafe-argument"
  ].map((name) => `@typescript-eslint/${name}`);
  const config = await eslint.calculateConfigForFile(filePath);
  for (const rule of rules) assert.equal(config.rules[rule][0], 2, rule);
  const [result] = await eslint.lintText(
    `
      import JSONModel from "sap/ui/model/json/JSONModel";
      const model = new JSONModel();
      const data = model.getData();
      data.method();
      function readModel() { return model.getData(); }
      function consume(value: string): void { console.log(value); }
      consume(model.getProperty("/id"));
      readModel();
    `,
    { filePath }
  );
  const findings = new Set(result.messages.map((message) => message.ruleId));
  for (const rule of rules) assert.ok(findings.has(rule), `${rule}: ${JSON.stringify(result.messages)}`);
});

test("custom-data filters accept encoded strings and ignore non-string values", () => {
  const controller = new (loadController("BaseTable"))();
  let applied;
  controller.table = {
    getBinding: () => ({
      filter: (filters) => {
        applied = filters;
      }
    }),
    getInfoToolbar: () => undefined
  };
  const item = {
    getKey: () => "race/number___EQ___115a",
    getCustomData: () =>
      ["lane___EQ___1", undefined, null, false, 0, {}].map((value) => ({
        getKey: () => "filter",
        getValue: () => value
      }))
  };
  controller.onHandleFilterDialogConfirm(controlEvent({ filterItems: [item], filterString: "Selected" }));
  assert.deepEqual(
    Array.from(applied, (filter) => ({ ...filter.info })),
    [
      { path: "lane", operator: "EQ", value1: "1", value2: undefined },
      { path: "race/number", operator: "EQ", value1: "115a", value2: undefined }
    ]
  );
});

test("custom-data sort columns must be nonempty strings", () => {
  const controller = new (loadController("BaseTable"))();
  const sorts = [];
  controller.sortTable = (...args) => sorts.push(args);
  for (const value of [undefined, null, "", 7, false, {}]) {
    controller.onSortDialogConfirm(
      controlEvent({
        sortItem: { getKey: () => "number", getCustomData: () => [{ getKey: () => "column", getValue: () => value }] },
        sortDescending: true
      })
    );
  }
  assert.deepEqual(sorts, []);
  controller.onSortDialogConfirm(
    controlEvent({
      sortItem: {
        getKey: () => "number",
        getCustomData: () => [{ getKey: () => "column", getValue: () => "raceNumber" }]
      },
      sortDescending: true
    })
  );
  assert.deepEqual(sorts, [["raceNumber", true, "number"]]);
});

test("athlete club navigation accepts numeric IDs including zero and ignores nonnumeric model values", () => {
  const controller = new (loadController("AthleteDetails"))();
  const ids = [];
  controller.component.getRouter = () => ({
    navTo: (route, { clubId }) => {
      assert.equal(route, Routes.ClubDetails);
      ids.push(clubId);
    }
  });
  const model = new JSONModel();
  controller.models.set("athlete", model);
  for (const value of [undefined, null, "7", false, {}]) {
    model.getProperty = () => value;
    controller.onClubPress();
  }
  assert.deepEqual(ids, []);
  for (const value of [0, 7]) {
    model.getProperty = () => value;
    controller.onClubPress();
  }
  assert.deepEqual(ids, [0, 7]);
});

test("encoded filter decoding preserves first components, boolean conversion, and range values", () => {
  const controller = new (loadController("BaseTable"))();
  for (const [key, path, operator, value1, value2] of [
    ["race/number___EQ___115a", "race/number", "EQ", "115a", undefined],
    ["cancelled___EQ___true", "cancelled", "EQ", true, undefined],
    ["cancelled___EQ___false", "cancelled", "EQ", false, undefined],
    ["year___EQ___2000", "year", "EQ", "2000", undefined],
    ["dateTime___BT___2026-05-23___2026-05-24", "dateTime", "BT", "2026-05-23", "2026-05-24"],
    ["active___BT___true___false", "active", "BT", true, "false"],
    ["", "", undefined, undefined, undefined]
  ]) {
    const filter = controller.createFilter(key);
    assert.deepEqual({ ...filter.info }, { path, operator, value1, value2 }, key);
  }
});

for (const name of ["BaseTable", "Launchpad"]) {
  test(`${name} delegates fragment IDs, ownership and dependents to the native loader`, async () => {
    const controller = new (loadController(name))();
    const calls = [];
    const fragment = { addStyleClass() {}, openBy() {} };
    controller.view.getId = () => `${name}View`;
    controller.fragmentLoader = async (options) => {
      calls.push(options);
      return fragment;
    };
    if (name === "BaseTable") {
      const first = controller.getViewSettingsDialog("test.Settings");
      const second = controller.getViewSettingsDialog("test.Settings");
      assert.equal(await first, fragment);
      assert.equal(await second, fragment);
    } else {
      controller.onShowLoginPress(controlEvent({}, {}));
      await setImmediate();
      assert.equal(controller.popover, fragment);
    }
    assert.equal(calls.length, 1);
    assert.equal(calls[0].id, `${name}View`);
    assert.equal(calls[0].controller, controller);
    assert.deepEqual(controller.dependents, [fragment]);
  });
  test(`${name} permits native fragment retries after failure without duplicating ownership`, async () => {
    const controller = new (loadController(name))();
    let loads = 0;
    const content = { addStyleClass() {}, openBy() {} };
    controller.fragmentLoader = async () => {
      if (++loads === 1) throw new Error("Synthetic fragment failure");
      return content;
    };
    if (name === "BaseTable") {
      const results = await Promise.allSettled([
        controller.getViewSettingsDialog("test.Settings"),
        controller.getViewSettingsDialog("test.Settings")
      ]);
      assert.ok(results.every((result) => result.status === "rejected"));
      assert.equal(loads, 1);
      assert.equal(await controller.getViewSettingsDialog("test.Settings"), content);
    } else {
      controller.onShowLoginPress(controlEvent({}, {}));
      await setImmediate();
      assert.equal(controller.popoverPromise, undefined);
      controller.onShowLoginPress(controlEvent({}, {}));
      await setImmediate();
      assert.equal(controller.popover, content);
    }
    assert.equal(loads, 2);
    assert.deepEqual(controller.dependents, [content]);
  });
}

test("shared race/heat keyboard navigation preserves commands, F5 handling, and back-route fallbacks", () => {
  for (const [name, channel, model, fallback] of [
    ["RaceDetails", EventBusChannels.Race, ModelNames.RaceNavigation, Routes.Races],
    ["HeatDetails", EventBusChannels.Heat, ModelNames.HeatNavigation, Routes.Heats]
  ]) {
    const controller = new (loadController(name))();
    const bus = new FakeEventBus();
    controller.component.getEventBus = () => bus;
    let prevented = 0;
    for (const key of ["ArrowLeft", "ArrowRight", "ArrowUp", "Home", "ArrowDown", "End", "F5", "?", "constructor"]) {
      controller.onKeyDown({ key, preventDefault: () => prevented++ });
    }
    assert.deepEqual(
      bus.published,
      ["previous", "next", "first", "first", "last", "last"].map((event) => ({ channel, event }))
    );
    assert.equal(prevented, 1);
    const navigation = new JSONModel();
    controller.component.getModel = (key) => (key === model ? navigation : undefined);
    const targets = [];
    controller.navBack = (route) => targets.push(route);
    for (const back of [undefined, "", Routes.StartPage]) {
      navigation.setData({ back });
      controller.onNavBack();
    }
    assert.deepEqual(targets, [fallback, fallback, Routes.StartPage]);
  }
});

test("unowned controllers retain optional fallbacks and reject required router/backend operations", async () => {
  const controller = new BaseController();
  controller.component = undefined;
  assert.equal(controller.getComponent(), undefined);
  assert.equal(controller.getContentDensityClass(), "sapUiSizeCozy");
  assert.equal(controller.getEventBus(), undefined);
  assert.equal(controller.i18n("msg.dataUpdated"), "");
  assert.deepEqual(controller.getComponentJSONModel(ModelNames.Race).getData(), {});
  assert.deepEqual(controller.getViewJSONModel("missing").getData(), {});
  assert.throws(() => controller.getRouter(), /no owning application component/);
  await assert.rejects(controller.getActiveRegatta(), /no owning application component/);
  await assert.rejects(controller.getFilters(), /no owning application component/);

  const owned = new BaseController();
  const router = {};
  owned.component.getRouter = () => router;
  const regatta = { id: 7 };
  const filters = { dates: ["2026-05-23"] };
  owned.component.getActiveRegatta = async () => new JSONModel(regatta);
  owned.component.getFilters = async () => new JSONModel(filters);
  assert.equal(owned.getComponent(), owned.component);
  assert.equal(owned.getRouter(), router);
  assert.equal(await owned.getActiveRegatta(), regatta);
  assert.equal(await owned.getFilters(), filters);
});

test("translation lookup tolerates a pending bundle and retains ready-bundle arguments and fallback", () => {
  const controller = new BaseController();
  controller.component.getResourceBundle = () => undefined;
  assert.equal(controller.i18n("msg.dataUpdated"), "");
  const calls = [];
  controller.component.getResourceBundle = () => ({
    getText: (key, args) => {
      calls.push({ key, args });
      return key === "missing" ? undefined : `${key}: ${args.join(", ")}`;
    }
  });
  const args = [7, "Regatta"];
  assert.equal(controller.i18n("title", args), "title: 7, Regatta");
  assert.deepEqual(calls, [{ key: "title", args }]);
  assert.equal(controller.i18n("missing"), "");
});

test("authentication lookup always returns a boolean and preserves the existing login/logout truthiness", () => {
  for (const flag of [true, false, undefined, null, 1, 0, "", "false"]) {
    const controller = new (loadController("Launchpad"))();
    controller.models.set("identity", new JSONModel({ authenticated: flag }));
    assert.equal(controller.isAuthenticated(), Boolean(flag));
    const actions = [];
    controller.logout = () => actions.push("logout");
    controller.popover = { isOpen: () => true, close: () => actions.push("close login") };
    controller.onShowLoginPress(controlEvent({}, {}));
    assert.deepEqual(actions, [flag ? "logout" : "close login"]);
  }
  const controller = new (loadController("Launchpad"))();
  assert.equal(controller.isAuthenticated(), false, "an absent identity model remains unauthenticated");
});

test("optional control and binding lookups keep their existing missing-value paths", () => {
  const athletes = new (loadController("AthletesTable"))();
  athletes.view.byId = () => undefined;
  athletes.selectedClubId = 7;
  assert.doesNotThrow(() => athletes.synchronizeClubSelection());

  for (const name of ["ClubDetails", "ScoringTable"]) {
    const controller = new (loadController(name))();
    controller.view.byId = () => undefined;
    controller.onInit();
    assert.equal(controller.table, undefined);
    assert.doesNotThrow(() => controller.onSearchFieldLiveChange(controlEvent({ newValue: "47" })));
    controller.table = { getBinding: () => undefined };
    assert.doesNotThrow(() => controller.onSearchFieldLiveChange(controlEvent({ newValue: "47" })));
  }

  const schedule = new (loadController("ScheduleTable"))();
  schedule.view.byId = () => ({ getBinding: () => undefined });
  schedule.onInit();
  assert.doesNotThrow(() => schedule.onSearchFieldLiveChange(controlEvent({ newValue: "47" })));

  const map = new (loadController("Map"))();
  map.control = undefined;
  map.onInit();
  assert.equal(map.centerClubsButton, undefined);
  assert.equal(map.centerRegattaButton, undefined);
  assert.doesNotThrow(() => map.onCenterButtonPress(controlEvent({}, {})));

  const timekeeping = new (loadController("Timekeeping"))();
  timekeeping.byId = (id) => {
    if (id === "timestripTable") return {};
    if (id === "timestripScroll") return { attachBrowserEvent() {} };
    return undefined;
  };
  timekeeping.onInit();
  assert.equal(timekeeping.statusButton, undefined);
  const commands = [];
  timekeeping.sendCommand = (command) => commands.push(command);
  for (const split of ["Start", "Finish"]) {
    timekeeping.onLoadHeats(
      controlEvent(
        {},
        {
          getBindingContext: () => ({ getObject: () => ({ split }) }),
          getBinding: () => undefined
        }
      )
    );
  }
  assert.deepEqual(commands, ["GetHeatsReadyToStart", "GetHeatsStarted"]);
});

test("component model and channel signatures reject unsupported names and broad strings while view-local access stays unrestricted", () => {
  const configPath = new URL("../tsconfig.json", import.meta.url).pathname;
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, new URL("../", import.meta.url).pathname);
  // Type-probe declarations are intentionally unused; production unused checks run through ts-typecheck.
  const options = {
    ...parsed.options,
    noEmit: true,
    composite: false,
    incremental: false,
    noUnusedLocals: false,
    noUnusedParameters: false
  };
  const fixturePath = new URL("../webapp/model/ComponentModelNames.type-test.ts", import.meta.url).pathname;
  const fixture = `
    import BaseController from "../controller/Base.controller";
    import BaseTableController from "../controller/BaseTable.controller";
    import type Component from "../Component";
    import type ResourceBundle from "sap/base/i18n/ResourceBundle";
    import type Table from "sap/m/Table";
    import { ModelNames, type ComponentModelName } from "./ModelNames";
    import { EventBusChannels, EventBusEvents, type EventBusChannel, type EventBusEventId } from "./EventBus";
    import type { NavigationData, NotificationDraft, IdRouteArguments, MetricRow, ClubConflictRow } from "./Types";
    import Formatter from "./Formatter";
    import type { Race } from "./generated/rest/Race";
    import type { Regatta } from "./generated/rest/Regatta";
    import type { Filters } from "./generated/rest/Filters";
    import type { Notification } from "./generated/rest/Notification";
    import type { Athlete } from "./generated/rest/Athlete";
    import type { AgeClass } from "./generated/rest/AgeClass";
    import type { Club } from "./generated/rest/Club";
    import type { Crew } from "./generated/rest/Crew";
    import type { Entry } from "./generated/rest/Entry";
    import type { HeatEntry } from "./generated/rest/HeatEntry";
    import type { Credentials } from "./generated/rest/Credentials";
    import type { Statistics } from "./generated/rest/Statistics";
    import type { ClubConflictRace } from "./generated/rest/ClubConflictRace";
    import type { Monitoring } from "./generated/monitoring/Monitoring";
    import type { MonitoringEvent } from "./generated/ws/MonitoringEvent";
    import type { Heat } from "./generated/rest/Heat";
    import type { Timestamp } from "./generated/timekeeping/Timestamp";
    import type { TimekeepingCommand } from "./generated/ws/TimekeepingCommand";
    import type { TimekeepingServerEvent } from "./generated/ws/TimekeepingServerEvent";
    import type { UpdateNotificationRequest } from "./generated/rest/UpdateNotificationRequest";

    const omittedCaptureTime: TimekeepingCommand = { AddTimestamp: { split: "Start" } };
    const nullCaptureTime: TimekeepingCommand = { AddTimestamp: { split: "Finish", time: null } };
    const unitCommand: TimekeepingCommand = "GetHeatsStarted";
    // @ts-expect-error Rust's canonical unit variant is a string, not a null-valued object.
    const legacyUnit: TimekeepingCommand = { GetHeatsStarted: null };
    const nullableTimestamp: Timestamp = { time: "2026-05-23T08:00:00Z", split: "Start", heat_nr: null, bib: null, persisted: false };
    // @ts-expect-error Nullable response properties are required, not omitted.
    const missingBib: Timestamp = { time: "2026-05-23T08:00:00Z", split: "Start", heat_nr: null, persisted: false };
    const heatWithoutOptionalFields: Heat = { id: 1, number: 1, roundCode: "F", groupValue: 0, state: 0, cancelled: false, round: 64 };
    // @ts-expect-error Serde omits missing heat dates, rather than emitting null.
    const nullHeatDate: Heat = { ...heatWithoutOptionalFields, dateTime: null };
    const flattenedPage: TimekeepingServerEvent = { TimeStripPage: { request_id: 1, time_stamps: [nullableTimestamp], next_before: null } };
    // @ts-expect-error serde(flatten) does not wrap the cursor/page fields in another page object.
    const nestedPage: TimekeepingServerEvent = { TimeStripPage: { request_id: 1, page: { time_stamps: [], next_before: null } } };
    const clearNotification: UpdateNotificationRequest = { text: null, priority: null };
    // @ts-expect-error Notification title cannot be cleared with null.
    const nullNotificationTitle: UpdateNotificationRequest = { title: null };

    const navigation: NavigationData = { isFirst: false, isLast: false, disabled: true };
    // @ts-expect-error An omitted back route is not an explicitly undefined route.
    const undefinedBack: NavigationData = { isFirst: false, isLast: false, disabled: true, back: undefined };
    // @ts-expect-error Required backend fields cannot be replaced with undefined.
    const undefinedRaceNumber: Race = { id: 47, number: undefined };
    class MissingOverrideProbe extends BaseController {
      // @ts-expect-error Lifecycle overrides require the override modifier.
      onInit(): void {}
    }
    class InitializedFieldsProbe {
      value = "ready";
      clearable: string | undefined;
      // @ts-expect-error Required fields must be initialized, not merely declared.
      uninitialized: string;
    }

    const race: Race = { id: 47, number: "115a", shortLabel: "M1x", longLabel: "Single", comment: "", distance: 1500, lightweight: false, state: 0, cancelled: false, entriesCount: 1, seeded: false, groupMode: 0, heatsCount: 1 };
    // @ts-expect-error Backend race numbers are strings, not numbers.
    const numericRace: Race = { id: 47, number: 115 };
    const regatta: Regatta = { id: 7, title: "Test", subTitle: "", venue: "Heidelberg", startDate: "2026-05-23", endDate: "2026-05-24", url: "" };
    const filters: Filters = { boatClasses: [], ageClasses: [], distances: [1500], dates: ["2026-05-23"], lightweight: [false, true], rounds: [{ id: 4, code: "V" }], blocks: [{ begin: "2026-05-23T08:00:00Z", end: "2026-05-23T12:00:00Z", heats: 5 }] };
    const notification: Notification = { id: 1, title: "Test", priority: 2, visible: true, modifiedAt: "2026-05-23T08:00:00Z", eventId: 7 };
    const draft: NotificationDraft = { title: "Test", priority: "2", text: null, visible: true };
    const club: Club = { id: 1, shortName: "Club", city: "Heidelberg" };
    const athlete: Athlete = { id: 1, firstName: "Ada", lastName: "Example", gender: "W", year: "2000", club };
    // @ts-expect-error Birth years are serialized as text by Rust.
    const numericYear: Athlete = { ...athlete, year: 2000 };
    const entry: Entry = { id: 1, shortLabel: "Club", cancelled: false, club, race, heats: [{ id: 2, number: 1, roundCode: "F", groupValue: 0, state: 0, cancelled: false, round: 64 }] };

    const ageClass: AgeClass = { id: 1, caption: "Masters", abbreviation: "MM", suffix: "", gender: "M", numSubClasses: 1 };
    const heat: Heat = { ...heatWithoutOptionalFields, race: { ...race, ageClass } };
    const heatEntry: HeatEntry = { id: 1, lane: 1, entry, result: { rankSort: 1, rankLabel: "1", result: "", netTime: 0, points: 0 } };
    const crew: Crew = { id: 1, pos: 1, cox: true, athlete, roundFrom: 0, roundTo: 64 };

    // Formatters accept complete generated payloads and missing data during loading.
    Formatter.raceLabel(race);
    Formatter.nrRaceLabel(race);
    Formatter.raceStateLabel(race);
    Formatter.raceStateHighlight(race);
    Formatter.distanceLabel(race);
    Formatter.raceEntryHighlight(race, entry);
    Formatter.heatsLabel(race, [heat]);
    Formatter.heatStateLabel(heat);
    Formatter.heatStateHighlight(heat);
    Formatter.heatLabel(heat);
    Formatter.heatEntryHighlight(heatEntry);
    Formatter.athleteLabel(athlete);
    Formatter.crewLabel([crew]);
    Formatter.boatLabel(0, entry);
    Formatter.bibBoatLabel(0, { ...entry, bib: 1 });
    Formatter.raceLabel(undefined);
    Formatter.nrRaceLabel(undefined);
    Formatter.raceStateLabel(undefined);
    Formatter.raceStateHighlight(undefined);
    Formatter.distanceLabel(undefined);
    Formatter.raceEntryHighlight(undefined, undefined);
    Formatter.heatsLabel(undefined, undefined);
    Formatter.heatStateLabel(undefined);
    Formatter.heatStateHighlight(undefined);
    Formatter.heatLabel(undefined);
    Formatter.heatEntryHighlight(undefined);
    Formatter.athleteLabel(undefined);
    Formatter.crewLabel(undefined);
    Formatter.boatLabel(0, undefined);
    Formatter.bibBoatLabel(0, undefined);
    // @ts-expect-error Incomplete objects are not complete backend race payloads.
    const incompleteRace: Race = { shortLabel: "M1x" };
    // @ts-expect-error Race formatters require complete race objects when data is supplied.
    Formatter.raceLabel({ shortLabel: "M1x" });
    // @ts-expect-error Heat formatters require complete heat objects when data is supplied.
    Formatter.heatStateLabel({ state: 0 });
    // @ts-expect-error Boat formatters require complete entry objects when data is supplied.
    Formatter.boatLabel(0, { shortLabel: "Club" });
    // @ts-expect-error Nested age classes use the complete generated contract.
    Formatter.heatLabel({ ...heat, race: { ...race, ageClass: { numSubClasses: 1 } } });
    // @ts-expect-error Heat-entry highlights use the complete generated result contract.
    Formatter.heatEntryHighlight({ ...heatEntry, result: { rankSort: 1 } });
    // @ts-expect-error Athlete labels use the complete generated club contract.
    Formatter.athleteLabel({ ...athlete, club: { shortName: "Club" } });
    // @ts-expect-error Crew labels require complete crew objects.
    Formatter.crewLabel([{ athlete, cox: true }]);
    // @ts-expect-error Formatter inputs retain generated string race numbers.
    Formatter.nrRaceLabel({ ...race, number: 115 });
    // @ts-expect-error Formatter inputs retain generated numeric bibs.
    Formatter.bibBoatLabel(0, { ...entry, bib: "1" });

    function bundleContract(component: Component): void {
      const pending: ResourceBundle | undefined = component.getResourceBundle();
      // @ts-expect-error Resource-bundle readiness must be established before treating it as available.
      const guaranteed: ResourceBundle = component.getResourceBundle();
      if (pending) pending.getText("app.title");
    }

    const route: IdRouteArguments<"raceId"> = { raceId: "47" };
    // @ts-expect-error UI5 route arguments remain strings until explicitly converted.
    const numericRoute: IdRouteArguments<"raceId"> = { raceId: 47 };
    const credentials: Credentials = { username: "operator", password: "test" };
    // @ts-expect-error Login fields are text, not arbitrary model values.
    const numericCredentials: Credentials = { username: 47, password: "test" };
    const statistics: Statistics = { races: { all: 3, driven: 2, cancelled: 1 }, heats: { all: 3, cancelled: 0, scheduled: 3, seeded: 0, started: 0, finished: 0, official: 0 }, entries: { all: 3, cancelled: 0, registeringClubs: 1, athletes: 3, athletesMale: 1, athletesFemale: 2, clubs: 1, seats: 3, seatsCox: 0 }, athletes: null, medals: { rowers: 4, coxes: 1 } };
    // @ts-expect-error Statistics totals are numbers, not display strings.
    const textStatistics: Statistics = { races: { all: "3", driven: 2, cancelled: 1 } };
    const monitoring: Monitoring = { app: { memCurrent: 1024, memMax: 2048 }, sys: { cpus: [{ name: "CPU", usage: 42.5, frequency: 1000, brand: "CPU", vendor: "Vendor" }], mem: { total: 1024, used: 512, available: 512, free: 512 }, disks: [], uptime: { secs: 123, nanos: 0 } }, db: { connections: { total: 1, used: 0, idle: 1, created: 1, closedIdleTimeout: 0, closedMaxLifetime: 0, closedError: 0 }, userPools: [], caches: { accesses: 1, hits: 1, misses: 0, entries: 1, hitRate: 100 } } };
    const update: MonitoringEvent = { Update: { monitoring } };
    // @ts-expect-error CPU percentages must support numeric formatting.
    const textMonitoring: Monitoring = { sys: { cpus: [{ name: "CPU", usage: "42.5" }] } };
    const metric: MetricRow = { name: "Total", value: 3, group: "1" };
    // @ts-expect-error Metric values are numeric totals or formatted text, not booleans.
    const booleanMetric: MetricRow = { name: "Total", value: true, group: "1" };
    const conflict: ClubConflictRace = { raceId: 47, raceNumber: "115a", raceShortLabel: "Race", raceLongLabel: "Test race", heats: [{ heatNumber: 1, conflicts: [{ clubId: 7, clubName: "Club", bibs: [1, 2] }] }] };
    const conflictRow: ClubConflictRow = { raceId: 47, raceNumber: "115a", raceShortLabel: "Race", raceLongLabel: "Test race", heatNumber: 1, clubId: 7, clubName: "Club", bibs: "1, 2" };
    // @ts-expect-error Conflict payload bibs are numeric, not joined display text.
    const textConflict: ClubConflictRace = { raceId: 47, raceNumber: "115a", raceShortLabel: "Race", raceLongLabel: "Test race", heats: [{ heatNumber: 1, conflicts: [{ clubId: 7, clubName: "Club", bibs: "1, 2" }] }] };
    // Rust Decimal coordinates serialize as strings; missing coordinates are omitted.
    const mapClub: Club = { id: 7, city: "Heidelberg", latitude: "49.4" };

    class TypedRaceTableProbe extends BaseTableController<Race> {
      protected onItemChanged(item: Race): void {
        const id: number = item.id;
        // @ts-expect-error The generic row hook preserves the race ID type.
        const wrongId: string = item.id;
        // @ts-expect-error Race row data does not expose athlete fields.
        item.firstName;
      }
    }
    class WrongRowTableProbe extends BaseTableController<Race> {
      // @ts-expect-error A subclass cannot replace the numeric row identity with text.
      protected onItemChanged(item: { id: string }): void {}
    }

    const eventIds: EventBusEventId[] = Object.values(EventBusEvents);
    // @ts-expect-error Unknown event IDs are rejected.
    const typo: EventBusEventId = "itemChange";
    // @ts-expect-error Channels are not event IDs.
    const channelAsEvent: EventBusEventId = EventBusChannels.Race;

    class ComponentProbe extends BaseController {
      async payloads(): Promise<void> {
        const regattaId: number = (await this.getActiveRegatta()).id;
        const options: Filters = await this.getFilters();
        // @ts-expect-error Regatta lookup returns a numeric ID.
        const wrongId: string = (await this.getActiveRegatta()).id;
      }
      check(name: ComponentModelName, arbitrary: string): void {
        this.getComponentJSONModel(name);
        for (const supported of Object.values(ModelNames)) this.getComponentJSONModel(supported);
        this.getComponentJSONModel("identity");
        // @ts-expect-error View-local names are not component model names.
        this.getComponentJSONModel("entries");
        // @ts-expect-error i18n is a ResourceModel, not a JSONModel.
        this.getComponentJSONModel("i18n");
        // @ts-expect-error Typos are rejected.
        this.getComponentJSONModel("raceNva");
        // @ts-expect-error An unconstrained string is not a supported model name.
        this.getComponentJSONModel(arbitrary);
        this.getViewJSONModel(arbitrary);
      }
    }
    class TableProbe extends BaseTableController {
      protected onItemChanged(): void {}
      check(table: Table, arbitrary: string, channel: EventBusChannel): void {
        // @ts-expect-error Event IDs cannot be broad strings.
        const broadEvent: EventBusEventId = arbitrary;
        this.init(table, EventBusChannels.Race, ModelNames.RaceNavigation);
        this.init(table, EventBusChannels.Heat, ModelNames.HeatNavigation);
        this.init(table, channel);
        this.init(table);
        // @ts-expect-error Unsupported navigation model names are rejected.
        this.init(table, "race", "racesNav");
        // @ts-expect-error Navigation model names cannot be broad strings.
        this.init(table, "race", arbitrary);
        // @ts-expect-error Unsupported channels are rejected.
        this.init(table, "races");
        // @ts-expect-error A model name is not an event-bus channel.
        this.init(table, ModelNames.Identity);
        // @ts-expect-error Channels cannot be broad strings.
        this.init(table, arbitrary);
      }
    }
  `;
  // Compile an in-memory fixture against the real signatures without writing files or emitting build assets.
  const host = ts.createCompilerHost(options);
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (fileName, languageVersion, onError, shouldCreateNewSourceFile) =>
    fileName === fixturePath
      ? ts.createSourceFile(fileName, fixture, languageVersion, true)
      : getSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile);
  const program = ts.createProgram([...parsed.fileNames, fixturePath], options, host);
  const diagnostics = [...parsed.errors, ...ts.getPreEmitDiagnostics(program)];
  assert.equal(
    diagnostics.length,
    0,
    ts.formatDiagnosticsWithColorAndContext(diagnostics, {
      getCanonicalFileName: (fileName) => fileName,
      getCurrentDirectory: () => new URL("../", import.meta.url).pathname,
      getNewLine: () => "\n"
    })
  );
});

test("event-bus channels and event IDs retain their wire values and controllers use constants", () => {
  assert.deepEqual({ ...EventBusChannels }, { Race: "race", Heat: "heat" });
  assert.deepEqual(
    { ...EventBusEvents },
    { First: "first", Previous: "previous", Next: "next", Last: "last", ItemChanged: "itemChanged" }
  );
  for (const name of ["BaseTable", "RacesTable", "HeatsTable", "RaceDetails", "HeatDetails"]) {
    const source = readFileSync(new URL(`../webapp/controller/${name}.controller.ts`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /(?:subscribe|unsubscribe|publish)\("(?:race|heat)"/);
    assert.doesNotMatch(
      source,
      /(?:subscribe|unsubscribe|publish)\([^,]+,\s*"(?:first|previous|next|last|itemChanged)"/
    );
    assert.match(source, /from "\.\.\/model\/EventBus"/);
  }
});

test("base-table navigation subscriptions preserve event IDs and cleanup only their own channel", () => {
  const bus = new FakeEventBus();
  const controllers = [EventBusChannels.Race, EventBusChannels.Heat].map((channel) => {
    const controller = new (loadController("BaseTable"))();
    controller.component.getEventBus = () => bus;
    controller.init({ getBindingInfo: () => ({ model: `${channel}s` }) }, channel);
    return controller;
  });
  const expectedEvents = ["first", "previous", "next", "last"];
  assert.deepEqual(
    bus.subscriptions.map(({ channel, event }) => ({ channel, event })),
    ["race", "heat"].flatMap((channel) => expectedEvents.map((event) => ({ channel, event })))
  );
  controllers[0].onExit();
  assert.deepEqual(
    bus.subscriptions.map(({ channel, event }) => ({ channel, event })),
    expectedEvents.map((event) => ({ channel: "heat", event }))
  );
  controllers[1].onExit();
  assert.equal(bus.subscriptions.length, 0);
});

function tableNavigationFixture(items) {
  const controller = new (loadController("BaseTable"))();
  const bus = new FakeEventBus();
  const initialState = { isFirst: false, isLast: false, disabled: true, back: Routes.Races };
  const navigation = new JSONModel(initialState);
  const selections = [];
  const changes = [];
  let selected = null;
  const table = {
    getBindingInfo: () => ({ model: "races" }),
    getItems: () => items,
    getSelectedItem: () => selected,
    indexOfItem: (item) => items.indexOf(item),
    setSelectedItem: (item) => {
      selections.push(item);
      selected = item;
    },
    getGrowingInfo: () => ({ actual: items.length }),
    setGrowingThreshold() {},
    getBinding: () => ({ filter() {} })
  };
  controller.component.getEventBus = () => bus;
  controller.component.getModel = () => navigation;
  controller.init(table, EventBusChannels.Race, ModelNames.RaceNavigation);
  controller.onItemChanged = (item) => {
    changes.push(item);
    bus.publish(EventBusChannels.Race, EventBusEvents.ItemChanged, {});
  };
  return { controller, bus, navigation, initialState, selections, changes, table };
}

test("empty, invalid, and unbound table selections do not dispatch row changes or alter navigation", () => {
  for (const items of [
    [],
    [{ getBindingContext: () => undefined }],
    [{ getBindingContext: () => ({ getObject: () => undefined }) }],
    [{ getBindingContext: () => ({ getObject: () => null }) }]
  ]) {
    const fixture = tableNavigationFixture(items);
    for (const event of [EventBusEvents.First, EventBusEvents.Previous, EventBusEvents.Next, EventBusEvents.Last]) {
      fixture.bus.publish(EventBusChannels.Race, event, {});
    }
    for (const index of [-1, 10, 0.5]) fixture.controller.setCurrentItem(index);
    assert.deepEqual(fixture.selections, []);
    assert.deepEqual(fixture.changes, []);
    assert.equal(fixture.navigation.getData(), fixture.initialState);
    assert.ok(fixture.bus.published.every(({ event }) => event !== EventBusEvents.ItemChanged));
    fixture.controller.onExit();
  }
});

test("valid table navigation preserves first/previous/next/last selection and navigation flags", () => {
  const data = [{ id: 1 }, { id: 2 }, { id: 3 }];
  const items = data.map((row) => ({ getBindingContext: () => ({ getObject: () => row }) }));
  const fixture = tableNavigationFixture(items);
  for (const [event, index] of [
    [EventBusEvents.First, 0],
    [EventBusEvents.Next, 1],
    [EventBusEvents.Previous, 0],
    [EventBusEvents.Last, 2],
    [EventBusEvents.Previous, 1]
  ]) {
    fixture.bus.publish(EventBusChannels.Race, event, {});
    assert.equal(fixture.table.getSelectedItem(), items[index]);
    assert.equal(fixture.changes.at(-1), data[index]);
    assert.deepEqual(
      { ...fixture.navigation.getData() },
      { isFirst: index === 0, isLast: index === 2, disabled: false }
    );
  }
  assert.deepEqual(fixture.changes, [data[0], data[1], data[0], data[2], data[1]]);
  fixture.controller.onExit();
});

test("generic table navigation rejects only missing row data, not valid falsey values", () => {
  for (const value of [false, 0, ""]) {
    const item = { getBindingContext: () => ({ getObject: () => value }) };
    const fixture = tableNavigationFixture([item]);
    fixture.bus.publish(EventBusChannels.Race, EventBusEvents.First, {});
    assert.deepEqual(fixture.changes, [value]);
    assert.deepEqual(fixture.selections, [item]);
    fixture.controller.onExit();
  }
});

for (const [name, channel, load] of [
  ["RaceDetails", EventBusChannels.Race, "loadRaceModel"],
  ["HeatDetails", EventBusChannels.Heat, "loadHeatModel"]
]) {
  test(`${name} preserves channel commands and visibility-scoped item-change subscriptions`, async () => {
    const controller = new (loadController(name))();
    const bus = new FakeEventBus();
    let loads = 0;
    controller.component.getEventBus = () => bus;
    controller[load] = async () => {
      loads++;
      return true;
    };
    controller.onBeforeShow();
    assert.equal(bus.subscriptions.length, 1);
    assert.equal(bus.subscriptions[0].channel, channel);
    assert.equal(bus.subscriptions[0].event, "itemChanged");
    for (const handler of ["onFirstPress", "onPreviousPress", "onNextPress", "onLastPress"]) controller[handler]();
    assert.deepEqual(
      bus.published,
      ["first", "previous", "next", "last"].map((event) => ({ channel, event }))
    );
    bus.publish(channel === "race" ? "heat" : "race", "itemChanged", {});
    assert.equal(loads, 0, "the other channel cannot reload these details");
    bus.publish(channel, "itemChanged", {});
    await setImmediate();
    assert.equal(loads, 1);
    controller.onBeforeHide();
    assert.equal(bus.subscriptions.length, 0);
    bus.publish(channel, "itemChanged", {});
    await setImmediate();
    assert.equal(loads, 1, "hidden details remain unsubscribed");
  });
}

test("component registers separate selection and navigation models under the unchanged shared names", async () => {
  const component = new (loadComponent())();
  component.bootstrap = async () => {};
  component.init();
  try {
    for (const name of ["race", "heat"]) assert.deepEqual({ ...component.getModel(name).getData() }, {});
    const raceNav = component.getModel("raceNav").getData();
    const heatNav = component.getModel("heatNav").getData();
    assert.deepEqual({ ...raceNav }, { isFirst: false, isLast: false, disabled: false });
    assert.deepEqual({ ...heatNav }, { ...raceNav });
    assert.notEqual(raceNav, heatNav);
    raceNav.isFirst = true;
    assert.equal(heatNav.isFirst, false);
    await setImmediate();
  } finally {
    component.exit();
  }
});

test("entry navigation keeps race/heat selections and back targets in the shared component models", () => {
  for (const [name, handler, data, target, back] of [
    ["AthleteDetails", "onSelectionChange", { race: { id: 47 } }, "race", Routes.Athletes],
    ["ClubDetails", "onSelectionChange", { race: { id: 47 } }, "race", Routes.ClubDetails],
    ["RaceDetails", "onEntriesItemPress", { heats: [{ id: 47 }] }, "heat", Routes.RaceDetails]
  ]) {
    const controller = new (loadController(name))();
    const models = new Map([target, `${target}Nav`].map((key) => [key, new JSONModel()]));
    const navigations = [];
    controller.component.getModel = (key) => models.get(key);
    controller.component.getRouter = () => ({ navTo: (route, params) => navigations.push({ route, params }) });
    controller[handler](controlEvent({ listItem: { getBindingContext: () => ({ getObject: () => data }) } }));
    assert.equal(models.get(target).getData().id, 47);
    assert.deepEqual(
      { ...models.get(`${target}Nav`).getData() },
      { isFirst: false, isLast: false, disabled: true, back }
    );
    assert.deepEqual(
      navigations.map(({ route, params }) => ({ route, params: { ...params } })),
      [
        target === "race"
          ? { route: Routes.RaceDetails, params: { raceId: 47 } }
          : { route: Routes.HeatDetails, params: { heatId: 47 } }
      ]
    );
  }
});

test("component initialization does not request reload confirmation or alter unrelated browser listeners", async () => {
  const Component = loadComponent();
  const first = new Component();
  const second = new Component();
  const unrelatedHandler = () => {};
  addBrowserListener("beforeunload", unrelatedHandler);
  const handlersBefore = new Set(browserListeners.get("beforeunload"));
  // Exercise initialization and inherited cleanup without starting backend requests.
  first.bootstrap = second.bootstrap = async () => {};
  try {
    first.init();
    second.init();
    assert.deepEqual(browserListeners.get("beforeunload"), handlersBefore);
    let prevented = 0;
    for (const handler of browserListeners.get("beforeunload")) handler({ preventDefault: () => prevented++ });
    assert.equal(prevented, 0, "reloading must not be cancelled to display a confirmation");
    first.exit();
    second.exit();
    assert.equal(first.baseExitCalls, 1);
    assert.equal(second.baseExitCalls, 1);
    assert.deepEqual(browserListeners.get("beforeunload"), handlersBefore);
    await setImmediate();
  } finally {
    removeBrowserListener("beforeunload", unrelatedHandler);
  }
});

test("i18n loads asynchronously and routing waits for the cached bundle and formatter initialization", async () => {
  const manifest = JSON.parse(readFileSync(new URL("../webapp/manifest.json", import.meta.url), "utf8"));
  assert.equal(manifest["sap.ui5"].models.i18n.settings.async, true);
  let resolve;
  const bundle = new Promise((done) => {
    resolve = done;
  });
  const resolved = { getText: (key) => key };
  const steps = [];
  const Component = loadComponent({
    bundle,
    onFormatterInit: (value) => {
      assert.equal(value, resolved);
      steps.push("formatter");
    },
    onInitialize: (component) => {
      assert.equal(component.getResourceBundle(), resolved);
      steps.push("router");
    }
  });
  const component = new Component();
  component.bootstrap = async () => {
    steps.push("backend");
  };
  assert.equal(component.getResourceBundle(), undefined, "the bundle is not ready before initialization");
  assert.equal(component.init(), undefined, "the UI5 lifecycle hook must stay synchronous");
  assert.deepEqual(steps, ["backend"]);
  assert.equal(component.getResourceBundle(), undefined, "the getter exposes the pending bundle state");
  resolve(resolved);
  await setImmediate();
  assert.equal(component.getResourceBundle(), resolved);
  assert.deepEqual(steps, ["backend", "formatter", "router"]);
  component.exit();
});

test("an already loaded resource bundle also initializes routing exactly once", async () => {
  let starts = 0;
  const Component = loadComponent({
    onInitialize: () => {
      starts++;
    }
  });
  const component = new Component();
  component.bootstrap = async () => {};
  assert.equal(component.init(), undefined);
  await setImmediate();
  assert.equal(starts, 1);
  component.exit();
});

test("a resource-bundle rejection is handled without starting untranslated routes", async () => {
  let starts = 0;
  const error = new Error("Synthetic i18n failure");
  const Component = loadComponent({
    bundle: Promise.reject(error),
    onInitialize: () => {
      starts++;
    }
  });
  const component = new Component();
  component.bootstrap = async () => {};
  assert.equal(component.init(), undefined);
  await setImmediate();
  assert.equal(starts, 0);
  assert.ok(errors.some(([context, value]) => context === "Failed to load i18n resource bundle" && value === error));
  component.exit();
});

test("bootstrap registers the regatta before filters settle, and a filter retry registers its model", async () => {
  const requests = [];
  let rejectFilters;
  const pendingFilters = new Promise((_, reject) => {
    rejectFilters = reject;
  });
  const regatta = { id: 7, title: "Test Regatta" };
  const filters = { boatClasses: [] };
  const Component = loadComponent({
    loadData: async (url) => {
      requests.push(url);
      if (url === "/api/active_regatta") return regatta;
      assert.equal(url, "/api/regattas/7/filters");
      return requests.length === 2 ? pendingFilters : filters;
    }
  });
  const component = new Component();
  const bootstrap = component.bootstrap();
  await setImmediate();
  assert.equal(component.getModel("regatta").getData(), regatta, "title data is bindable while filters are pending");
  assert.equal(component.getModel("filters"), undefined);
  rejectFilters(new Error("Synthetic filter failure"));
  await bootstrap;
  assert.equal(component.getModel("regatta").getData().title, "Test Regatta");
  assert.equal(component.getModel("filters"), undefined);

  const [first, concurrent] = await Promise.all([component.getFilters(), component.getFilters()]);
  assert.equal(first, concurrent);
  assert.equal(first, component.getModel("filters"), "a consumer retry must register the shared model too");
  assert.equal(first.getData(), filters);
  assert.equal(await component.getFilters(), first);
  assert.equal(await component.getActiveRegatta(), component.getModel("regatta"));
  assert.deepEqual(requests, ["/api/active_regatta", "/api/regattas/7/filters", "/api/regattas/7/filters"]);
});

test("a filter consumer recovers both registered models after bootstrap regatta lookup fails", async () => {
  let regattaRequests = 0;
  let filterRequests = 0;
  const Component = loadComponent({
    loadData: async (url) => {
      if (url === "/api/active_regatta") {
        if (++regattaRequests === 1) throw new Error("Synthetic regatta failure");
        return { id: 7, title: "Recovered Regatta" };
      }
      assert.equal(url, "/api/regattas/7/filters");
      filterRequests++;
      return {};
    }
  });
  const component = new Component();
  await component.bootstrap();
  assert.equal(component.getModel("regatta"), undefined);
  assert.equal(component.getModel("filters"), undefined);
  await component.getFilters();
  assert.equal(component.getModel("regatta").getData().title, "Recovered Regatta");
  assert.ok(component.getModel("filters"));
  assert.equal(regattaRequests, 2, "concurrent bootstrap callers share the failed regatta request");
  assert.equal(filterRequests, 1);
});

const filterOptions = {
  dates: ["2026-05-23", "2026-05-24"],
  blocks: [
    { begin: "2026-05-23T08:00:00Z", end: "2026-05-23T12:00:00Z", heats: 5 },
    { begin: "2026-05-24T08:00:00Z", end: "2026-05-24T12:00:00Z", heats: 6 }
  ],
  boatClasses: [
    { id: 1, caption: "Single", abbreviation: "1x" },
    { id: 2, caption: "Double", abbreviation: "2x" }
  ],
  ageClasses: [
    { id: 3, caption: "Senior", suffix: "A" },
    { id: 4, caption: "Junior", suffix: "B" }
  ],
  distances: [1000, 1500],
  rounds: [{ code: "V" }, { code: "F" }],
  lightweight: [false, true]
};

function filterFixture(name, { filtersLoader = () => filterOptions, fragmentLoader } = {}) {
  const requests = [];
  const Component = loadComponent({
    loadData: async (url) => {
      requests.push(url);
      if (url === "/api/active_regatta") return { id: 7, title: "Test Regatta" };
      assert.equal(url, "/api/regattas/7/filters");
      return await filtersLoader();
    }
  });
  const component = new Component();
  const controller = new (loadController(name))();
  const isHeat = name === "HeatsTable";
  const modelName = isHeat ? "heats" : "races";
  controller.component.getActiveRegatta = () => component.getActiveRegatta();
  controller.component.getFilters = () => component.getFilters();
  controller.component.getEventBus = () => undefined;
  controller.control.getBindingInfo = () => ({ model: modelName });
  controller.control.getColumns = () => [];
  controller.control.getBinding = () => ({ sort() {} });
  controller.view.getId = () => `${name}View`;
  controller.view.addDependent = (dependent) => {
    controller.dependent = dependent;
  };
  const staticItems = (isHeat ? ["gender", "state"] : ["gender", "cancelled", "seeded"]).map(
    (key) => new FakeViewSettingsItem({ key })
  );
  const dialog = {
    items: [...staticItems],
    inserted: [],
    insertionIndices: [],
    opens: 0,
    addStyleClass() {},
    insertFilterItem(item, index) {
      this.items.splice(index, 0, item);
      this.inserted.push(item);
      this.insertionIndices.push(index);
    },
    open() {
      this.opens++;
    }
  };
  let fragments = 0;
  controller.loadFragment = async (options) => {
    fragments++;
    assert.equal(options.name, `de.regatta_hd.infoportal.view.${isHeat ? "Heats" : "Races"}FilterDialog`);
    return fragmentLoader ? await fragmentLoader(dialog, fragments) : dialog;
  };
  controller.onInit();
  const listRequests = [];
  controller.models.get(modelName).loadData = async (url) => {
    listRequests.push(url);
    controller.models.get(modelName).setData([{ id: 10 }]);
  };
  const match = () => controller.routes.get(isHeat ? Routes.Heats : Routes.Races)({});
  return { controller, component, dialog, requests, listRequests, staticItems, match, fragments: () => fragments };
}

function assertCompleteFilters({ controller, dialog, staticItems }) {
  const isHeat = controller instanceof loadController("HeatsTable");
  const prefix = isHeat ? "race/" : "";
  const expected = {
    boatClass: filterOptions.boatClasses.map(({ id }) => `${prefix}boatClass/id___EQ___${id}`),
    ageClass: filterOptions.ageClasses.map(({ id }) => `${prefix}ageClass/id___EQ___${id}`),
    distance: filterOptions.distances.map((distance) => `${prefix}distance___EQ___${distance}`),
    lightweight: filterOptions.lightweight.map((value) => `${prefix}lightweight___EQ___${value}`)
  };
  if (isHeat) {
    expected.day = filterOptions.dates.map((date) => `dateTime___Contains___${date}`);
    expected.block = filterOptions.blocks.map(({ begin, end }) => `dateTime___BT___${begin}___${end}`);
    expected.round = filterOptions.rounds.map(({ code }) => `roundCode___EQ___${code}`);
  }
  assert.equal(dialog.items.length, staticItems.length + Object.keys(expected).length);
  assert.deepEqual(dialog.insertionIndices, isHeat ? [0, 1, 2, 3, 5, 6, 7] : [0, 1, 2, 5]);
  assert.deepEqual(
    dialog.items.map((item) => item.getKey()),
    isHeat
      ? ["day", "block", "boatClass", "ageClass", "gender", "distance", "round", "lightweight", "state"]
      : ["boatClass", "ageClass", "distance", "gender", "cancelled", "lightweight", "seeded"]
  );
  assert.equal(new Set(dialog.items.map((item) => item.getKey())).size, dialog.items.length, "no duplicate categories");
  for (const item of staticItems) assert.ok(dialog.items.includes(item), "static filters are preserved");
  for (const [key, choices] of Object.entries(expected)) {
    const category = dialog.items.find((item) => item.getKey() === key);
    assert.ok(category, key);
    assert.equal(category.settings.multiSelect, key !== "lightweight", `selection mode for ${key}`);
    assert.equal(category.settings.text, key === "block" ? "Block" : `{i18n>common.${key}}`);
    assert.deepEqual(
      Array.from(category.items, (item) => item.getKey()),
      choices,
      key
    );
    const labels = {
      boatClass: ["Single (1x)", "Double (2x)"],
      ageClass: ["Senior A", "Junior B"],
      distance: ["1000m", "1500m"],
      lightweight: ["common.no", "common.yes"],
      day: ["Sa, 23.05.2026", "So, 24.05.2026"],
      block: ["Sa, 08:00 - Sa, 12:00: 5 {i18n>common.heats}", "So, 08:00 - So, 12:00: 6 {i18n>common.heats}"],
      round: ["Vorlauf", "Finale"]
    };
    assert.deepEqual(
      Array.from(category.items, (item) => item.settings.text),
      labels[key],
      `choice labels for ${key}`
    );
  }
}

test("heat filter choices use empty text when the round formatter has no label", async () => {
  const fixture = filterFixture("HeatsTable", { filtersLoader: () => ({ rounds: [{}, { code: "F" }] }) });
  await fixture.controller.onFilterButtonPress({});
  const category = fixture.dialog.items.find((item) => item.getKey() === "round");
  assert.ok(category);
  assert.deepEqual(
    Array.from(category.items, (item) => item.settings.text),
    ["", "Finale"]
  );
});

for (const name of ["RacesTable", "HeatsTable"]) {
  test(`${name} keeps selection and list-navigation state in the shared component models`, () => {
    const { controller } = filterFixture(name);
    const target = name === "RacesTable" ? "race" : "heat";
    const models = new Map([target, `${target}Nav`].map((key) => [key, new JSONModel()]));
    const bus = new FakeEventBus();
    controller.component.getModel = (key) => models.get(key);
    controller.component.getEventBus = () => bus;
    assert.equal(controller.navModelName, `${target}Nav`);
    assert.equal(controller.channelId, target);
    const selection = { id: 47 };
    controller.onItemChanged(selection);
    controller.updateNavModel({ isFirst: true, isLast: false, disabled: false });
    assert.equal(models.get(target).getData(), selection);
    assert.deepEqual({ ...models.get(`${target}Nav`).getData() }, { isFirst: true, isLast: false, disabled: false });
    assert.deepEqual(bus.published, [{ channel: target, event: "itemChanged" }]);
  });

  test(`${name} restores complete filters on a later route visit after a shared bootstrap failure`, async () => {
    let loads = 0;
    const fixture = filterFixture(name, {
      filtersLoader: () => {
        if (++loads === 1) throw new Error("Synthetic filter failure");
        return filterOptions;
      }
    });
    const { component, controller, dialog, requests, listRequests, match } = fixture;
    assert.equal(loads, 0, "category initialization belongs to route entry, not the one-time onInit");
    const bootstrap = component.bootstrap();
    assert.equal(match(), undefined, "route callbacks remain synchronous");
    await bootstrap;
    await setImmediate();
    assert.equal(component.getModel("regatta").getData().title, "Test Regatta");
    assert.equal(component.getModel("filters"), undefined);
    assert.equal(loads, 1, "bootstrap and route initialization share the filter request");
    assert.equal(listRequests.length, 1, "filter failure does not block list loading");
    assert.equal(dialog.inserted.length, 0);
    assert.deepEqual(controller.feedback, [false], "filter failure is reported visibly");

    match();
    await setImmediate();
    assertCompleteFilters(fixture);
    assert.ok(component.getModel("filters"));
    const selected = dialog.inserted[0].items[0];
    selected.selected = true;
    match();
    await controller.onFilterButtonPress({});
    await setImmediate();
    assertCompleteFilters(fixture);
    assert.equal(dialog.inserted[0].items[0], selected, "successful retries are cached without replacing selections");
    assert.equal(selected.selected, true);
    assert.equal(dialog.opens, 1);
    assert.equal(loads, 2);
    assert.equal(requests.filter((url) => url === "/api/active_regatta").length, 1);
    assert.equal(fixture.fragments(), 1);
    assert.equal(listRequests.length, 3);
  });

  test(`${name} shares pending category initialization across route entries and the filter button`, async () => {
    let resolve;
    const pending = new Promise((done) => {
      resolve = done;
    });
    const fixture = filterFixture(name, { filtersLoader: () => pending });
    fixture.match();
    fixture.match();
    const press = fixture.controller.onFilterButtonPress({});
    await setImmediate();
    assert.equal(fixture.listRequests.length, 2);
    assert.equal(fixture.dialog.opens, 0, "do not open an incomplete dialog while categories are pending");
    assert.equal(fixture.dialog.inserted.length, 0);
    resolve(filterOptions);
    await press;
    await setImmediate();
    assertCompleteFilters(fixture);
    assert.equal(fixture.dialog.opens, 1);
    assert.equal(fixture.requests.length, 2, "one regatta request and one filter request");
    assert.equal(fixture.fragments(), 1);
  });

  test(`${name} retries fragment initialization without refetching filters or duplicating categories`, async () => {
    const fixture = filterFixture(name, {
      fragmentLoader: (dialog, attempt) => {
        if (attempt === 1) throw new Error("Synthetic fragment failure");
        return dialog;
      }
    });
    fixture.match();
    await setImmediate();
    assert.equal(fixture.dialog.inserted.length, 0);
    assert.deepEqual(fixture.controller.feedback, [false]);
    fixture.match();
    await setImmediate();
    assertCompleteFilters(fixture);
    await fixture.controller.onFilterButtonPress({});
    assertCompleteFilters(fixture);
    assert.equal(fixture.fragments(), 2);
    assert.equal(fixture.requests.length, 2);
  });

  test(`${name} filter button reports loading failure and can recover without another route match`, async () => {
    let loads = 0;
    const fixture = filterFixture(name, {
      filtersLoader: () => {
        if (++loads === 1) throw new Error("Synthetic filter failure");
        return filterOptions;
      }
    });
    await fixture.controller.onFilterButtonPress({});
    assert.equal(fixture.dialog.opens, 0);
    assert.deepEqual(fixture.controller.feedback, [false]);
    await fixture.controller.onFilterButtonPress({});
    assertCompleteFilters(fixture);
    assert.equal(fixture.dialog.opens, 1);
    assert.equal(loads, 2);
    assert.equal(fixture.listRequests.length, 0);
  });

  test(`${name} does not repeatedly initialize absent or single-choice filter categories`, async () => {
    for (const options of [
      {},
      Object.fromEntries(Object.keys(filterOptions).map((key) => [key, []])),
      Object.fromEntries(Object.entries(filterOptions).map(([key, choices]) => [key, choices.slice(0, 1)]))
    ]) {
      const fixture = filterFixture(name, { filtersLoader: () => options });
      fixture.match();
      await setImmediate();
      const initialized = fixture.controller.filterDialogPromise;
      fixture.match();
      await fixture.controller.onFilterButtonPress({});
      assert.equal(fixture.controller.filterDialogPromise, initialized);
      assert.equal(fixture.dialog.inserted.length, 0);
      assert.deepEqual(fixture.dialog.items, fixture.staticItems);
      assert.equal(fixture.requests.length, 2);
      assert.equal(fixture.fragments(), 1);
    }
  });
}

test("heat route arguments are consumed synchronously, before a pooled event is cleared", async () => {
  const controller = new (loadController("HeatDetails"))();
  const loads = [];
  controller.updateNavOnPatternMatched = () => {};
  controller.loadHeatModel = () => {
    loads.push(controller.heatId);
    return Promise.resolve(true);
  };
  controller.onInit();
  const event = controlEvent({ arguments: { heatId: 47 } });
  assert.equal(controller.routes.get(Routes.HeatDetails)(event), undefined);
  event.getParameter = event.getParameters = () => {
    throw new Error("Event was already cleared");
  };
  assert.deepEqual(loads, [47]);
  await setImmediate();
  assert.deepEqual(controller.feedback, []);
});

test("club athlete filters capture and apply the club ID before loading", async () => {
  const controller = new (loadController("AthletesTable"))();
  let resolve;
  const loaded = new Promise((done) => {
    resolve = done;
  });
  const filters = [];
  controller.loadModel = () => loaded;
  controller.applyClubFilter = (id) => filters.push(id);
  controller.onInit();
  const event = controlEvent({ arguments: { clubId: 7 } });
  assert.equal(controller.routes.get(Routes.ClubAthletes)(event), undefined);
  event.getParameter = event.getParameters = () => {
    throw new Error("Event was already cleared");
  };
  assert.deepEqual(filters, [7]);
  resolve(true);
  await setImmediate();
  assert.deepEqual(filters, [7]);
});

function athletesFixture(athletes = []) {
  const controller = new (loadController("AthletesTable"))();
  let applied = [];
  const table = { getBinding: () => ({ filter: (filters) => (applied = filters) }) };
  const comboBox = {
    selectedKey: "",
    value: "",
    setSelectedKey(key) {
      this.selectedKey = key;
      const item = controller.models
        .get("clubFilter")
        .getData()
        .slice(0, controller.models.get("clubFilter").iSizeLimit)
        .find((choice) => choice.key === key);
      // Match UI5: unknown keys retain the old visual selection unless cleared first.
      if (!key) this.value = "";
      else if (item) this.value = item.text;
      return this;
    }
  };
  controller.view.byId = (id) => (id === "athletesTable" ? table : comboBox);
  controller.component.getActiveRegatta = () => Promise.resolve(new JSONModel({ id: 7 }));
  controller.onInit();
  const model = controller.models.get("athletes");
  model.loadData = async (url) => {
    assert.equal(url, "/api/regattas/7/athletes");
    model.setData(athletes);
  };
  const match = (clubId) =>
    controller.routes.get(clubId === undefined ? Routes.Athletes : Routes.ClubAthletes)(
      controlEvent({ arguments: clubId === undefined ? {} : { clubId: String(clubId) } })
    );
  const visibleIds = () =>
    Array.from(model.getData())
      .filter((athlete) => applied.every((filter) => matchesClubSearch(filter, athlete)))
      .map((athlete) => athlete.id);
  const select = (key) =>
    controller.onClubSelectionChange({
      getParameters: () => ({ selectedItem: key ? { getKey: () => key } : undefined })
    });
  return { controller, comboBox, model, match, visibleIds, select };
}

test("club choices exceed 100 entries and track collection growth, shrinkage, and empty refreshes", async () => {
  const { controller, comboBox, model, match, select, visibleIds } = athletesFixture();
  let athletes = [];
  model.loadData = async () => model.setData(athletes);
  for (const count of [150, 225, 3, 0]) {
    athletes = Array.from({ length: count }, (_, index) => ({
      id: index + 1,
      club: { id: index + 1, shortName: `Club ${String(index + 1).padStart(3, "0")}` }
    }));
    match();
    await setImmediate();
    const choices = controller.models.get("clubFilter");
    assert.equal(choices.getData().slice(0, choices.iSizeLimit).length, count);
    assert.equal(choices.iSizeLimit, Math.max(1, count));
    assert.equal(model.iSizeLimit, 100, "the athlete-table model must keep its own default limit");
    if (count) {
      select(String(count));
      assert.equal(comboBox.selectedKey, String(count));
      assert.equal(comboBox.value, `Club ${String(count).padStart(3, "0")}`);
      assert.deepEqual(visibleIds(), [count]);
    } else {
      assert.equal(comboBox.selectedKey, "");
      assert.equal(comboBox.value, "");
    }
  }
});

test("ready-heat updates expose all choices without expanding the other timekeeping models", () => {
  const { controller } = timekeepingFixture();
  for (const count of [150, 225, 3, 0]) {
    const heats = Array.from({ length: count }, (_, index) => ({ id: index + 1, number: index + 1 }));
    controller.socket.onmessage({ data: JSON.stringify({ HeatsReadyToStart: { heats } }) });
    const model = controller.models.get("heats");
    assert.equal(model.getData().slice(0, model.iSizeLimit).length, count);
    assert.equal(model.iSizeLimit, Math.max(1, count));
    if (count) assert.equal(model.getData().slice(0, model.iSizeLimit).at(-1).number, count);
    for (const name of ["timestrip", "aquariusHeats"]) {
      assert.equal(controller.models.get(name).iSizeLimit, 100, `${name} must keep its own limit`);
    }
  }
  controller.onExit();
});

test("started heat responses update only Finish choices and preserve their full size", () => {
  const { controller } = timekeepingFixture();
  const ready = [{ id: 7, number: 7, state: 1 }];
  controller.socket.onmessage({ data: JSON.stringify({ HeatsReadyToStart: { heats: ready } }) });
  for (const count of [150, 225, 3, 0]) {
    const heats = Array.from({ length: count }, (_, index) => ({ id: index + 1, number: index + 1, state: 2 }));
    controller.socket.onmessage({ data: JSON.stringify({ HeatsStarted: { heats } }) });
    const model = controller.models.get("startedHeats");
    assert.equal(model.getData().slice(0, model.iSizeLimit).length, count);
    assert.equal(model.iSizeLimit, Math.max(1, count));
    assert.deepEqual(JSON.parse(JSON.stringify(controller.models.get("heats").getData())), ready);
    controller.socket.onmessage({ data: JSON.stringify({ HeatsReadyToStart: { heats: ready } }) });
    assert.equal(controller.models.get("startedHeats").getData().length, count);
    for (const name of ["timestrip", "aquariusHeats"]) {
      assert.equal(controller.models.get(name).iSizeLimit, 100);
    }
  }
  controller.onExit();
});

test("club athlete routes replace A with empty B, including during loading and on failure", async () => {
  const { controller, comboBox, model, match, visibleIds } = athletesFixture([
    { id: 11, club: { id: 1, shortName: "Club A" } }
  ]);
  match(1);
  await setImmediate();
  assert.deepEqual(visibleIds(), [11]);
  assert.equal(comboBox.value, "Club A");
  model.loadData = () => Promise.reject({ statusCode: 503, statusText: "Unavailable" });
  match(2);
  assert.equal(controller.clubFilter.getPath(), "club/id");
  assert.equal(controller.clubFilter.getValue1(), 2);
  assert.deepEqual(visibleIds(), []);
  assert.equal(comboBox.selectedKey, "2");
  assert.equal(comboBox.value, "", "missing clubs must not retain another club's label");
  await setImmediate();
  assert.deepEqual(visibleIds(), []);
  match();
  assert.deepEqual(visibleIds(), [11]);
  assert.equal(comboBox.selectedKey, "");
  await setImmediate();
});

test("a fresh empty-club route stays restricted after a successful athlete load", async () => {
  const { controller, comboBox, match, visibleIds } = athletesFixture([
    { id: 11, club: { id: 1, shortName: "Club A" } }
  ]);
  match(2);
  assert.equal(controller.clubFilter.getValue1(), 2);
  await setImmediate();
  assert.deepEqual(visibleIds(), []);
  assert.equal(comboBox.selectedKey, "2");
  assert.equal(comboBox.value, "");
});

test("equal club names retain separate ID choices and restrict routes and manual selections by ID", async () => {
  const { controller, comboBox, match, visibleIds, select } = athletesFixture([
    { id: 11, lastName: "Alice", club: { id: 1, shortName: "Same club" } },
    { id: 12, lastName: "Bob", club: { id: 1, shortName: "Same club" } },
    { id: 21, lastName: "Alice", club: { id: 2, shortName: "Same club" } }
  ]);
  match(1);
  await setImmediate();
  const choices = Array.from(controller.models.get("clubFilter").getData());
  assert.deepEqual(
    choices.map((choice) => choice.key),
    ["1", "2"]
  );
  assert.notEqual(choices[0].text, choices[1].text);
  assert.equal(comboBox.selectedKey, "1");
  assert.deepEqual(visibleIds(), [11, 12]);
  match(2);
  assert.deepEqual(visibleIds(), [21]);
  await setImmediate();
  select("1");
  assert.deepEqual(visibleIds(), [11, 12]);
  controller.onSearchFieldLiveChange({ getParameters: () => ({ newValue: " Alice " }) });
  assert.deepEqual(visibleIds(), [11]);
  select("2");
  assert.deepEqual(visibleIds(), [21]);
  select("");
  assert.deepEqual(visibleIds(), [11, 21], "clearing the club must preserve text search");
  assert.equal(comboBox.selectedKey, "");
});

test("late athlete loads use current club selection and cannot restore an obsolete route restriction", async () => {
  for (const [firstClub, currentClub] of [
    [1, 2],
    [undefined, 2],
    [1, undefined]
  ]) {
    const athletes = [
      { id: 11, club: { id: 1, shortName: "Club A" } },
      { id: 21, club: { id: 2, shortName: "Club B" } }
    ];
    const { comboBox, model, match, visibleIds } = athletesFixture(athletes);
    const pending = [];
    model.loadData = () => new Promise((resolve) => pending.push(resolve));
    match(firstClub);
    await setImmediate();
    match(currentClub);
    await setImmediate();
    model.setData(athletes);
    pending[1]();
    await setImmediate();
    pending[0]();
    await setImmediate();
    assert.equal(comboBox.selectedKey, currentClub === undefined ? "" : String(currentClub));
    assert.equal(comboBox.value, currentClub === undefined ? "" : "Club B");
    assert.deepEqual(visibleIds(), currentClub === undefined ? [11, 21] : [21]);
  }
});

test("refresh rebuilds choices without losing the current club restriction", async () => {
  const { controller, comboBox, model, match, visibleIds } = athletesFixture([
    { id: 11, club: { id: 1, shortName: "Club A" } }
  ]);
  match(1);
  await setImmediate();
  const enabled = [];
  model.loadData = async () => model.setData([{ id: 21, club: { id: 2, shortName: "Club B" } }]);
  await controller.onRefreshButtonPress({ getSource: () => ({ setEnabled: (value) => enabled.push(value) }) });
  assert.deepEqual(enabled, [false, true]);
  assert.deepEqual(controller.feedback, [true]);
  assert.equal(comboBox.selectedKey, "1");
  assert.equal(comboBox.value, "");
  assert.deepEqual(visibleIds(), []);
});

test("club-entry crew search safely rejects omitted, empty, and malformed crews", () => {
  const controller = new (loadController("ClubDetails"))();
  const crewMatches = controller.createSearchFilters("alice")[0].getFilters()[0].getTest();
  for (const crews of [
    undefined,
    null,
    [],
    {},
    "not an array",
    [null, undefined, {}],
    [42, "alice", { athlete: "alice" }, { athlete: [] }],
    [{ athlete: null }],
    [{ athlete: { firstName: 42, lastName: null } }]
  ]) {
    assert.equal(crewMatches(crews), false);
  }
});

test("club-entry crew search matches first or last names case-insensitively", () => {
  const controller = new (loadController("ClubDetails"))();
  const crewMatches = controller.createSearchFilters("ALIce")[0].getFilters()[0].getTest();
  assert.equal(crewMatches([{ athlete: { firstName: "Alice" } }]), true);
  assert.equal(crewMatches([{ athlete: { lastName: "MacAlice" } }]), true);
  assert.equal(crewMatches([null, {}, { athlete: { firstName: null, lastName: "ALICE" } }]), true);
  assert.equal(crewMatches([{ athlete: { firstName: "Bob", lastName: "Smith" } }]), false);
});

// Only the predicates, conjunctions, Contains and EQ operators used by these
// club/athlete filters are simulated here; this is not a full UI5 filtering engine.
function matchesClubSearch(filter, entry) {
  const nested = filter.getFilters();
  if (nested) {
    return filter.isAnd()
      ? nested.every((child) => matchesClubSearch(child, entry))
      : nested.some((child) => matchesClubSearch(child, entry));
  }
  const value = filter
    .getPath()
    .split("/")
    .filter(Boolean)
    .reduce((object, key) => object?.[key], entry);
  const predicate = filter.getTest();
  if (predicate) return predicate(value);
  if (filter.getOperator() === "EQ") return value === filter.getValue1();
  assert.equal(filter.getOperator(), "Contains");
  return value != null && String(value).toLowerCase().includes(String(filter.getValue1()).toLowerCase());
}

test("club-entry search retains race-number matches without crew and clears on blank text", () => {
  const controller = new (loadController("ClubDetails"))();
  const entries = [
    { id: 1, race: { number: "202" } },
    { id: 2, race: { number: "303" }, crew: [] },
    { id: 3, race: { number: "404" }, crew: [{ athlete: { firstName: "Rower 202" } }] },
    { id: 4, race: { number: "505" }, crew: null },
    { id: 5, race: { number: "606" }, crew: [null, {}] }
  ];
  let applied;
  let matched;
  controller.table = {
    getBinding: () => ({
      filter: (filters) => {
        applied = filters;
        matched = entries.filter((entry) => filters.every((filter) => matchesClubSearch(filter, entry)));
      }
    })
  };
  controller.onSearchFieldLiveChange({ getParameters: () => ({ newValue: " 202 " }) });
  assert.equal(applied[0].isAnd(), false);
  const raceFilter = applied[0].getFilters()[1];
  assert.equal(raceFilter.getPath(), "race/number");
  assert.equal(raceFilter.getValue1(), "202");
  assert.deepEqual(
    matched.map((entry) => entry.id),
    [1, 3]
  );
  controller.onSearchFieldLiveChange({ getParameters: () => ({ newValue: "   " }) });
  assert.equal(applied.length, 0);
  assert.deepEqual(matched, entries);
});

test("race refresh restores the disabled button even when loading rejects", async () => {
  const controller = new (loadController("RaceDetails"))();
  const enabled = [];
  controller.loadRaceModel = () => Promise.reject(new Error("Synthetic race failure"));
  controller.onRefreshButtonPress({ getSource: () => ({ setEnabled: (value) => enabled.push(value) }) });
  assert.deepEqual(enabled, [false]);
  await setImmediate();
  assert.deepEqual(enabled, [false, true]);
  assert.deepEqual(controller.feedback, [false]);
});

// XML bindings are runtime references, so TypeScript alone cannot detect an
// accidental visibility reduction of their inherited handlers or formatters.
function visibilityModel() {
  const directory = new URL("../webapp/controller/", import.meta.url);
  const byModule = new Map();
  const byClass = new Map();
  const files = readdirSync(directory).filter((file) => file.endsWith(".controller.ts"));
  for (const file of [...files, "../Component.ts", "../model/Formatter.ts"]) {
    const source = ts.createSourceFile(
      file,
      readFileSync(new URL(file, directory), "utf8"),
      ts.ScriptTarget.Latest,
      true
    );
    const declaration = source.statements.find(ts.isClassDeclaration);
    assert.ok(declaration, file);
    const moduleName = file.replace(/\.controller\.ts$/, "");
    byModule.set(moduleName, declaration);
    byClass.set(declaration.name.text, declaration);
  }
  const member = (declaration, name) => {
    const own = declaration.members.find((item) => item.name?.getText() === name);
    if (own) return own;
    const parent = declaration.heritageClauses?.find((clause) => clause.token === ts.SyntaxKind.ExtendsKeyword)
      ?.types[0];
    const base = parent && byClass.get(parent.expression.getText());
    return base && member(base, name);
  };
  const visibility = (item) => {
    assert.ok(item, "member must exist");
    if (item.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.PrivateKeyword)) return "private";
    if (item.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ProtectedKeyword)) return "protected";
    return "public";
  };
  return { byModule, byClass, member, visibility };
}

test("subclass helpers and table hooks are protected, while component APIs stay public", () => {
  const { byModule, byClass, member, visibility } = visibilityModel();
  const base = byModule.get("Base");
  for (const name of [
    "showDataUpdatedMessage",
    "showInfoMessageToast",
    "showErrorMessageToast",
    "showSuccessMessageToast",
    "refreshWithFeedback",
    "runAsync",
    "getContentDensityClass",
    "getEventBus",
    "getComponentJSONModel",
    "getRouter",
    "getViewJSONModel",
    "setViewModel",
    "navBack",
    "i18n",
    "updateJSONModel",
    "navToStartPage",
    "navToRaceDetails",
    "navToHeatDetails",
    "navToClubDetails",
    "navToClubAthletes",
    "navToAthleteDetails",
    "getFilters",
    "getActiveRegatta"
  ]) {
    assert.equal(visibility(member(base, name)), "protected", name);
  }
  const table = byModule.get("BaseTable");
  for (const name of [
    "init",
    "getViewSettingsDialog",
    "setSearchFilters",
    "clearFilters",
    "applyFilters",
    "sortTable",
    "onItemChanged"
  ]) {
    assert.equal(visibility(member(table, name)), "protected", name);
  }
  for (const name of ["AthletesTable", "ClubsTable", "HeatsTable", "RacesTable"]) {
    assert.equal(visibility(member(byModule.get(name), "onItemChanged")), "protected", name);
  }
  for (const name of ["getActiveRegatta", "getFilters", "getContentDensityClass", "getResourceBundle", "init"]) {
    assert.equal(visibility(member(byClass.get("Component"), name)), "public", name);
  }
});

test("XML-bound controller methods and formatter APIs retain public visibility", () => {
  const { byModule, byClass, member, visibility } = visibilityModel();
  const directory = new URL("../webapp/view/", import.meta.url);
  let checked = 0;
  for (const file of readdirSync(directory).filter((file) => file.endsWith(".xml"))) {
    const xml = readFileSync(new URL(file, directory), "utf8");
    const controllerName = xml
      .match(/\bcontrollerName="([^"]+)"/)?.[1]
      .split(".")
      .at(-1);
    const controller = controllerName && byModule.get(controllerName);
    const handlers = new Set([
      ...Array.from(xml.matchAll(/\b[\w:]+\s*=\s*["']\.([\w$]+)["']/g), (match) => match[1]),
      ...Array.from(
        xml.matchAll(/(?:formatter|group|groupHeaderFactory)\s*:\s*['"]\.([\w$.]+)['"]/g),
        (match) => match[1]
      )
    ]);
    for (const path of handlers) {
      if (path.startsWith("formatter.")) {
        if (controller) assert.equal(visibility(member(controller, "formatter")), "public", `${file}: formatter`);
        assert.equal(
          visibility(member(byClass.get("Formatter"), path.slice("formatter.".length))),
          "public",
          `${file}: ${path}`
        );
      } else if (controller) {
        assert.equal(visibility(member(controller, path)), "public", `${file}: ${path}`);
      } else {
        // Fragments receive their controller from their caller. All matching
        // app declarations must remain public (including base-table handlers).
        const candidates = [...byClass.values()].flatMap((declaration) =>
          declaration.members.filter((item) => item.name?.getText() === path)
        );
        assert.ok(candidates.length, `${file}: ${path}`);
        for (const candidate of candidates) assert.equal(visibility(candidate), "public", `${file}: ${path}`);
      }
      checked++;
    }
  }
  assert.ok(checked > 50, "expected broad coverage of view/fragment bindings");
});

test("the notifications route loads the Notifications view and controller", () => {
  const manifest = JSON.parse(readFileSync(new URL("../webapp/manifest.json", import.meta.url), "utf8"));
  const routing = manifest["sap.ui5"].routing;
  const route = routing.routes.find((item) => item.name === Routes.Notifications);
  assert.equal(route.pattern, "notifications");
  assert.equal(route.target, "notifications");
  assert.ok(!routing.routes.some((item) => item.name === "admin" || item.pattern === "admin"));
  assert.equal(routing.targets.admin, undefined);
  assert.equal(routing.targets[route.target].name, "Notifications");
  const launchpad = readFileSync(new URL("../webapp/view/Launchpad.view.xml", import.meta.url), "utf8");
  assert.match(launchpad, /press="\.navToNotifications"/);
  const view = readFileSync(new URL("../webapp/view/Notifications.view.xml", import.meta.url), "utf8");
  assert.match(view, /controllerName="de\.regatta_hd\.infoportal\.controller\.Notifications"/);
  const controller = readFileSync(new URL("../webapp/controller/Notifications.controller.ts", import.meta.url), "utf8");
  assert.match(controller, /export default class NotificationsController extends BaseController/);
  assert.ok(!readdirSync(new URL("../webapp/view/", import.meta.url)).includes("Admin.view.xml"));
  assert.ok(!readdirSync(new URL("../webapp/controller/", import.meta.url)).includes("Admin.controller.ts"));
});

test("route constants exactly match every manifest route name", () => {
  const manifest = JSON.parse(readFileSync(new URL("../webapp/manifest.json", import.meta.url), "utf8"));
  const names = Object.values(Routes);
  assert.equal(names.length, new Set(names).size, "route names must be unique");
  assert.deepEqual(names.sort(), manifest["sap.ui5"].routing.routes.map((route) => route.name).sort());
});

test("controller navigation and route lookups do not use string literals", () => {
  const directory = new URL("../webapp/controller/", import.meta.url);
  let checked = 0;
  for (const file of readdirSync(directory).filter((name) => name.endsWith(".ts"))) {
    const source = ts.createSourceFile(
      file,
      readFileSync(new URL(file, directory), "utf8"),
      ts.ScriptTarget.Latest,
      true
    );
    const isLiteral = (node) => node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node));
    const visit = (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        ["navTo", "getRoute", "navBack"].includes(node.expression.name.text)
      ) {
        assert.ok(!isLiteral(node.arguments[0]), `${file}: ${node.getText()}`);
        if (ts.isPropertyAccessExpression(node.arguments[0]) && node.arguments[0].expression.getText() === "Routes") {
          assert.ok(Object.hasOwn(Routes, node.arguments[0].name.text), `${file}: unknown route constant`);
        }
        checked++;
      }
      if (ts.isPropertyAssignment(node) && node.name.getText() === "back") {
        assert.ok(!isLiteral(node.initializer), `${file}: navigation back target must use a route constant`);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  assert.ok(checked >= 40, "expected all controller routing calls to be checked");
});

function tableSettingsFixture(phone = false) {
  const Component = loadComponent({ phone, loadData: async () => ({ id: 7 }) });
  const component = new Component();
  component.init();
  return component;
}

// Evaluate XML expressions against model data; this is not a browser/UI5 rendering fixture.
function detailsPopins(binding, model, tableId) {
  if (!binding) return [];
  const expression = binding.slice(2, -1).replaceAll(`%{tableSettings>/${tableId}}`, "mode");
  return Array.from(vm.runInNewContext(expression, { mode: model.getProperty(`/${tableId}`) }));
}

function detailsToggleValue(binding, model, tableId, phone = false) {
  const expression = binding
    .slice(2, -1)
    .replaceAll("%{device>/system/phone}", "phone")
    .replaceAll(`%{tableSettings>/required/${tableId}}`, "required")
    .replaceAll(`%{tableSettings>/${tableId}}`, "mode")
    .replaceAll("${i18n>common.hideDetails}", "hideDetails")
    .replaceAll("${i18n>common.showDetails}", "showDetails")
    .replaceAll("${i18n>common.hideDetailsTooltip}", "hideDetailsTooltip")
    .replaceAll("${i18n>common.showDetailsTooltip}", "showDetailsTooltip");
  return vm.runInNewContext(expression, {
    phone,
    mode: model.getProperty(`/${tableId}`),
    required: model.getProperty(`/required/${tableId}`),
    hideDetails: "Less",
    showDetails: "More",
    hideDetailsTooltip: "Hide details",
    showDetailsTooltip: "Show details"
  });
}

test("all 16 tables have details toggles only when their columns can be hidden", async () => {
  const directory = new URL("../webapp/view/", import.meta.url);
  const hideLow = new Set([
    "athleteEntriesTable",
    "athletesTable",
    "clubEntriesTable",
    "clubsTable",
    "heatsTable",
    "raceEntriesTable",
    "racesTable",
    "scheduleTable",
    "scoringTable"
  ]);
  for (const phone of [true, false]) {
    const component = tableSettingsFixture(phone);
    try {
      const model = component.getModel(ModelNames.TableSettings);
      const controller = new BaseController();
      controller.component = component;
      assert.ok(model instanceof JSONModel);
      assert.equal(model.bindingMode, "TwoWay");
      assert.deepEqual(Object.keys(model.getProperty("/required")), []);
      const tableIds = new Set();
      for (const file of readdirSync(directory).filter((name) => name.endsWith(".xml"))) {
        const source = readFileSync(new URL(file, directory), "utf8").replace(/<!--[\s\S]*?-->/g, "");
        for (const [tableSource] of source.matchAll(/<Table\b[\s\S]*?<\/Table>/g)) {
          const tableId = tableSource.match(/<Table\s+id="([^"]+)"/)?.[1];
          assert.ok(tableId, file);
          tableIds.add(tableId);
          const inTitle = ["raceEntriesTable", "heatEntriesTable"].includes(tableId);
          const toggleContainer = inTitle
            ? source.match(/<f:actions>[\s\S]*?<\/f:actions>/)?.[0]
            : tableSource.match(/<headerToolbar>[\s\S]*?<\/headerToolbar>/)?.[0];
          if (inTitle) assert.doesNotMatch(tableSource, /<headerToolbar>/);
          assert.doesNotMatch(source, /<SegmentedButton\b/);
          const toggles = [...(toggleContainer ?? "").matchAll(/<ToggleButton\b[\s\S]*?\/>/g)].map(
            ([toggle]) => toggle
          );
          assert.equal(toggles.length, hideLow.has(tableId) ? 1 : 0, file);
          const binding = tableSource.match(/hiddenInPopin="([^"]+)"/)?.[1];
          if (!hideLow.has(tableId)) {
            assert.equal(binding, undefined, file);
            assert.doesNotMatch(tableSource, /popinChanged=/);
            assert.doesNotMatch(source, /tableSettings>/);
            assert.equal(model.getProperty(`/${tableId}`), undefined, "unused table settings must be removed");
            if (["problemsTable", "statisticsTable", "monitoringTable", "aquariusHeatsTable"].includes(tableId)) {
              assert.doesNotMatch(tableSource, /<headerToolbar>/);
            }
            continue;
          }
          // Model bindings contain ">" inside quoted attributes, not just at the end of a tag.
          assert.match(tableSource, /<Column\b(?:[^>"']|"[^"]*"|'[^']*')*importance="Low"/);
          assert.ok(tableSource.includes(`popinChanged=".onTablePopinChanged($event, '${tableId}')"`), file);
          const [toggle] = toggles;
          const iconBinding = toggle.match(/icon="([^"]+)"/)?.[1];
          assert.equal(
            iconBinding,
            `{= %{tableSettings>/${tableId}} === 'show' ? 'sap-icon://detail-less' : 'sap-icon://detail-more' }`
          );
          assert.ok(toggle.includes('type="Transparent"'), file);
          assert.ok(toggle.includes(`press=".onTableDetailsPress($event, '${tableId}')"`), file);
          assert.doesNotMatch(toggle, /selectionChange=/);
          const textBinding = toggle.match(/text="([^"]+)"/)?.[1];
          assert.equal(
            textBinding,
            `{= %{device>/system/phone} ? '' : %{tableSettings>/${tableId}} === 'show' ? \${i18n>common.hideDetails} : \${i18n>common.showDetails} }`
          );
          const pressedBinding = toggle.match(/pressed="([^"]+)"/)?.[1];
          assert.equal(pressedBinding, `{= %{tableSettings>/${tableId}} === 'show' }`);
          const visibleBinding = toggle.match(/visible="([^"]+)"/)?.[1];
          assert.equal(visibleBinding, `{= %{tableSettings>/required/${tableId}} === true }`);
          assert.equal(detailsToggleValue(visibleBinding, model, tableId), false, "hide until a pop-in is reported");
          const tooltipBinding = toggle.match(/tooltip="([^"]+)"/)?.[1];
          assert.equal(
            tooltipBinding,
            `{= %{tableSettings>/${tableId}} === 'show' ? \${i18n>common.hideDetailsTooltip} : \${i18n>common.showDetailsTooltip} }`
          );
          assert.equal(binding, `{= %{tableSettings>/${tableId}} === 'hide' ? ['Low'] : [] }`, file);
          const priorities = ["Low"];
          assert.equal(model.getProperty(`/${tableId}`), phone ? "hide" : "show");
          assert.equal(detailsToggleValue(pressedBinding, model, tableId), !phone);
          assert.equal(
            detailsToggleValue(iconBinding, model, tableId),
            phone ? "sap-icon://detail-more" : "sap-icon://detail-less"
          );
          assert.equal(detailsToggleValue(tooltipBinding, model, tableId), phone ? "Show details" : "Hide details");
          assert.equal(detailsToggleValue(textBinding, model, tableId, phone), phone ? "" : "Less");
          assert.deepEqual(detailsPopins(binding, model, tableId), phone ? priorities : []);
          for (let cycle = 0; cycle < 3; cycle++) {
            for (const pressed of [phone, !phone]) {
              const event = {
                getParameters: () => ({ pressed }),
                getParameter(name) {
                  assert.equal(name, "pressed");
                  return pressed;
                }
              };
              controller.onTableDetailsPress(event, tableId);
              const mode = pressed ? "show" : "hide";
              assert.equal(model.getProperty(`/${tableId}`), mode);
              assert.equal(detailsToggleValue(pressedBinding, model, tableId), pressed);
              assert.equal(
                detailsToggleValue(iconBinding, model, tableId),
                pressed ? "sap-icon://detail-less" : "sap-icon://detail-more"
              );
              assert.equal(
                detailsToggleValue(tooltipBinding, model, tableId),
                pressed ? "Hide details" : "Show details"
              );
              assert.equal(
                detailsToggleValue(textBinding, model, tableId, phone),
                phone ? "" : pressed ? "Less" : "More"
              );
              controller.onTablePopinChanged(
                {
                  getParameters: () => ({
                    hasPopin: pressed,
                    visibleInPopin: pressed ? [{}] : [],
                    hiddenInPopin: pressed ? [] : [{}]
                  })
                },
                tableId
              );
              assert.equal(
                detailsToggleValue(visibleBinding, model, tableId),
                true,
                "visible and hidden pop-ins count"
              );
              assert.deepEqual(detailsPopins(binding, model, tableId), mode === "hide" ? priorities : []);
            }
          }
          const modeBeforeResize = model.getProperty(`/${tableId}`);
          controller.onTablePopinChanged(
            { getParameters: () => ({ hasPopin: false, visibleInPopin: [], hiddenInPopin: [] }) },
            tableId
          );
          assert.equal(detailsToggleValue(visibleBinding, model, tableId), false, "hide when every column fits");
          assert.equal(model.getProperty(`/${tableId}`), modeBeforeResize, "resizing must preserve the details mode");
          model.setProperty(`/${tableId}`, phone ? "hide" : "show");
        }
      }
      assert.equal(tableIds.size, 16);
      assert.deepEqual(
        Object.keys(model.getData())
          .filter((name) => name !== "required")
          .sort(),
        [...hideLow].sort()
      );
      assert.deepEqual(Object.keys(model.getProperty("/required")).sort(), [...hideLow].sort());
      const controllers = new URL("../webapp/controller/", import.meta.url);
      for (const file of readdirSync(controllers).filter((name) => name.endsWith(".ts"))) {
        assert.doesNotMatch(readFileSync(new URL(file, controllers), "utf8"), /initTableSettings|onTableDetailsChange/);
      }
    } finally {
      component.exit();
      await setImmediate();
    }
  }
});

test("popinChanged shows the toggle for visible or hidden pop-ins and hides it again when all columns fit", async () => {
  const component = tableSettingsFixture();
  try {
    const controller = new BaseController();
    controller.component = component;
    const model = component.getModel(ModelNames.TableSettings);
    const states = [
      { hasPopin: false, visibleInPopin: [], hiddenInPopin: [] },
      { hasPopin: true, visibleInPopin: [{}], hiddenInPopin: [] },
      { hasPopin: false, visibleInPopin: [], hiddenInPopin: [{}] },
      { hasPopin: true, visibleInPopin: [{}], hiddenInPopin: [{}] },
      { hasPopin: false, visibleInPopin: [], hiddenInPopin: [] }
    ];
    for (const state of states) {
      controller.onTablePopinChanged({ getParameters: () => state }, "racesTable");
      assert.equal(
        model.getProperty("/required/racesTable"),
        state.visibleInPopin.length > 0 || state.hiddenInPopin.length > 0
      );
      assert.equal(model.getProperty("/racesTable"), "show", "layout reports must not change the selected mode");
      assert.equal(model.getProperty("/required/heatsTable"), undefined, "other tables retain their own visibility");
    }
  } finally {
    component.exit();
    await setImmediate();
  }
});

test("resizing preserves the user's fewer-details selection and each table's independent toggle visibility", async () => {
  const component = tableSettingsFixture();
  try {
    const controller = new BaseController();
    controller.component = component;
    const model = component.getModel(ModelNames.TableSettings);
    controller.onTableDetailsPress({ getParameters: () => ({ pressed: false }) }, "racesTable");
    const narrow = { getParameters: () => ({ hasPopin: false, visibleInPopin: [], hiddenInPopin: [{}] }) };
    const wide = { getParameters: () => ({ hasPopin: false, visibleInPopin: [], hiddenInPopin: [] }) };
    controller.onTablePopinChanged(narrow, "racesTable");
    controller.onTablePopinChanged(narrow, "heatsTable");
    controller.onTablePopinChanged(wide, "racesTable");
    assert.equal(model.getProperty("/required/racesTable"), false);
    assert.equal(model.getProperty("/required/heatsTable"), true);
    assert.equal(model.getProperty("/racesTable"), "hide");
    controller.onTablePopinChanged(narrow, "racesTable");
    assert.equal(model.getProperty("/required/racesTable"), true);
    assert.equal(model.getProperty("/racesTable"), "hide");
    assert.equal(model.getProperty("/heatsTable"), "show");
  } finally {
    component.exit();
    await setImmediate();
  }
});

test("the single details toggle can be pressed and released without forcing its state or changing another table", async () => {
  const component = tableSettingsFixture();
  try {
    const controller = new BaseController();
    controller.component = component;
    const model = component.getModel(ModelNames.TableSettings);
    for (const pressed of [true, false, false, true]) {
      const event = {
        getParameters: () => ({ pressed }),
        getParameter(name) {
          assert.equal(name, "pressed");
          return pressed;
        },
        getSource() {
          throw new Error("The handler must not override the button's pressed state");
        }
      };
      controller.onTableDetailsPress(event, "racesTable");
      assert.equal(model.getProperty("/racesTable"), pressed ? "show" : "hide");
      assert.equal(model.getProperty("/heatsTable"), "show");
    }
  } finally {
    component.exit();
    await setImmediate();
  }
});

test("changing one table setting leaves other tables and backend refreshes independent", async () => {
  const component = tableSettingsFixture();
  try {
    const model = component.getModel(ModelNames.TableSettings);
    model.setProperty("/racesTable", "hide");
    assert.equal(model.getProperty("/heatsTable"), "show");
    model.setProperty("/athleteEntriesTable", "hide");
    assert.equal(model.getProperty("/clubEntriesTable"), "show");
    component.getModel(ModelNames.Race).setData({ id: 47 });
    component.getModel(ModelNames.Heat).setData({ id: 18 });
    assert.equal(component.getModel(ModelNames.TableSettings), model);
    assert.equal(model.getProperty("/racesTable"), "hide");
    assert.equal(model.getProperty("/athleteEntriesTable"), "hide");
  } finally {
    component.exit();
    await setImmediate();
  }
});

test("table selections persist for one component lifetime and new components get fresh device defaults", async () => {
  const first = tableSettingsFixture();
  const second = tableSettingsFixture();
  try {
    const firstModel = first.getModel(ModelNames.TableSettings);
    firstModel.setProperty("/racesTable", "hide");
    assert.equal(first.getModel(ModelNames.TableSettings), firstModel);
    const secondModel = second.getModel(ModelNames.TableSettings);
    assert.notEqual(firstModel, secondModel);
    assert.equal(secondModel.getProperty("/racesTable"), "show");
    assert.equal(firstModel.getProperty("/racesTable"), "hide");
  } finally {
    first.exit();
    second.exit();
    await setImmediate();
  }
});

test("notification translation keys are migrated consistently in every locale", () => {
  const directory = new URL("../webapp/i18n/", import.meta.url);
  const locales = readdirSync(directory).filter((file) => file.endsWith(".properties"));
  assert.ok(locales.length >= 2);
  const migrated = (key) =>
    key.startsWith("notifications.") || key === "launchpad.administration" || key === "common.actions";
  const bundles = locales.map((file) => {
    const entries = readFileSync(new URL(file, directory), "utf8")
      .split(/\r?\n/)
      .flatMap((line) => {
        const match = line.match(/^([^#!\s][^=]*)=(.*)$/);
        return match ? [[match[1].trim(), match[2]]] : [];
      });
    const bundle = new Map(entries);
    assert.ok(![...bundle.keys()].some((key) => key.startsWith("admin.")), file);
    const migratedEntries = entries.filter(([key]) => migrated(key));
    assert.equal(
      migratedEntries.length,
      new Set(migratedEntries.map(([key]) => key)).size,
      `duplicate keys in ${file}`
    );
    for (const key of ["notifications.title", "launchpad.administration", "common.actions"]) {
      assert.ok(bundle.get(key), `${file}: ${key}`);
    }
    return { file, bundle };
  });
  const expected = [...bundles[0].bundle.keys()].filter(migrated).sort();
  for (const { file, bundle } of bundles) assert.deepEqual([...bundle.keys()].filter(migrated).sort(), expected, file);

  let checked = 0;
  for (const file of [
    "controller/Notifications.controller.ts",
    "view/Notifications.view.xml",
    "view/Launchpad.view.xml",
    "view/TimekeepingTimestrip.fragment.xml"
  ]) {
    const source = readFileSync(new URL(`../webapp/${file}`, import.meta.url), "utf8");
    const references = [
      ...Array.from(source.matchAll(/i18n\(["']([^"']+)["']/g), (match) => match[1]),
      ...Array.from(source.matchAll(/i18n>([^}]+)\}/g), (match) => match[1])
    ];
    assert.ok(!references.some((key) => key.startsWith("admin.")), file);
    for (const key of references.filter(migrated)) {
      for (const { file: locale, bundle } of bundles)
        assert.ok(bundle.get(key), `${file}: ${key} missing in ${locale}`);
      checked++;
    }
  }
  assert.ok(checked > 25, "expected controller and XML translation coverage");
});
