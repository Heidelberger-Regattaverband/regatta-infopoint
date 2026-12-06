import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import vm from "node:vm";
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
  setData(data) {
    this.data = data;
  }
  setSizeLimit(limit) {
    this.iSizeLimit = limit;
  }
  setDefaultBindingMode() {
    return this;
  }
}

const browserListeners = new Map();
const addBrowserListener = (type, callback) => {
  if (!browserListeners.has(type)) browserListeners.set(type, new Set());
  browserListeners.get(type).add(callback);
};
const removeBrowserListener = (type, callback) => browserListeners.get(type)?.delete(callback);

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

class FakeWebSocket {
  static OPEN = 1;
  static CLOSED = 3;

  constructor(url) {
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
    this.busy = [];
    this.routes = new Map();
    this.routeHandlers = new Map();
    this.models = new Map();
    this.control = { setBusy: (value) => this.busy.push(value) };
    this.view = {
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
    if (id === "jquery") return () => ({ addClass() {} });
    if (id === "sap/m/MessageToast") return { show() {} };
    if (id === "sap/m/GroupHeaderListItem" || id === "sap/m/Dialog") return class {};
    if (id === "sap/m/ViewSettingsFilterItem" || id === "sap/m/ViewSettingsItem") return FakeViewSettingsItem;
    if (id === "sap/ui/model/Filter") return FakeFilter;
    if (id === "sap/m/MessageBox") return {};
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
        init(table) {
          this.table = table;
          this.filters = [];
          this.searchFilters = [];
        }
        sortTable() {}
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
    // Detail-controller navigation constants; no table controller is executed.
    if (id === "./HeatsTable.controller") return { HEAT_MODEL: "heat", HEAT_NAV_MODEL: "heatNav" };
    if (id === "./RacesTable.controller") return { RACE_MODEL: "race", RACE_NAV_MODEL: "raceNav" };
    if (id === "../model/Formatter") return name === "HeatsTable" ? loadFormatter() : {};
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
      location: { protocol: "https:", host: "test.invalid" },
      addEventListener: addBrowserListener,
      removeEventListener: removeBrowserListener,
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
BaseController.prototype.showDataUpdatedMessage = function (succeeded) {
  this.feedback.push(succeeded);
};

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
    controller.routes.get(clubId === undefined ? Routes.Map : Routes.MapClub)({
      getParameter: () => (clubId === undefined ? {} : { clubId: String(clubId) })
    });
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
      return match ? [[match[1].trim(), match[2]]] : [];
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
      if (id === "sap/ui/core/library") return { IndicationColor: {} };
      if (id === "sap/m/library") return { Priority: {} };
      throw new Error(`Unmocked formatter dependency: ${id}`);
    }
  });
  const formatter = module.exports.default;
  formatter.init(readBundle(locale));
  return formatter;
}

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
  const athlete = { firstName: "Ada", lastName: "River", year: 2000, club: {} };
  for (const [locale, cox, boat, ageClass] of [
    ["de", "St", "Boot", "AK"],
    ["en", "Cox", "Boat", "Age group"]
  ]) {
    const formatter = loadFormatter(locale);
    assert.equal(formatter.crewLabel([{ cox: true, athlete }]), `${cox}: Ada River (2000)`);
    assert.equal(formatter.crewLabel([{ cox: false, pos: 2, athlete }]), "2: Ada River (2000)");
    assert.equal(
      formatter.boatLabel(2, { shortLabel: "M1x", groupValue: 4, boatNumber: 2 }),
      `M1x - ${ageClass} B - ${boat} 2`
    );
    assert.equal(formatter.boatLabel(0, { shortLabel: "M1x", boatNumber: 2 }), `M1x - ${boat} 2`);
    assert.equal(formatter.boatLabel(0, { shortLabel: "M1x" }), "M1x");
    assert.equal(formatter.boatLabel(0, undefined), "");
    assert.equal(formatter.crewLabel([]), "");
  }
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

function timekeepingFixture() {
  const controller = new (loadController("Timekeeping"))();
  const icons = [];
  controller.control.setIcon = (icon) => icons.push(icon);
  controller.onInit();
  for (const name of ["timestrip", "aquariusHeats", "heats", "bibs"]) controller.models.get(name).setData([]);
  controller.routes.get(Routes.Timekeeping)({});
  return { controller, icons };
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
  queued.message({ data: JSON.stringify({ TimeStrip: { time_stamps: [{ time: "obsolete" }] } }) });
  assert.doesNotThrow(() => queued.message({ data: "obsolete malformed JSON" }));

  assert.equal(controller.socket, current);
  assert.equal(controller.models.get("timestrip").getData(), currentData);
  assert.equal(current.sent.length, sent, "an old open callback must not send another request on the new socket");
  assert.equal(icons.length, iconUpdates);
  assert.equal(icons.at(-1), "sap-icon://connected");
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
  queued.message({ data: JSON.stringify({ TimeStrip: { time_stamps: [{ time: "obsolete" }] } }) });
  assert.equal(controller.models.get("timestrip").getData(), currentData);
  assert.equal(icons.length, iconUpdates);
  controller.disconnect();
  assert.equal(socket.closeCalls, 1, "disconnect must be idempotent");
});

test("destroying timekeeping closes its socket and retains inherited cleanup", () => {
  const { controller } = timekeepingFixture();
  const socket = controller.socket;
  assert.equal(controller.onExit(), undefined);
  assert.equal(controller.socket, undefined);
  assert.equal(socket.closeCalls, 1);
  for (const handler of ["onopen", "onclose", "onmessage", "onerror"]) assert.equal(socket[handler], null);
  assert.equal(controller.baseExitCalled, true);
});

test("the active timekeeping socket still requests and updates data normally", () => {
  const { controller, icons } = timekeepingFixture();
  const socket = controller.socket;
  assert.equal(socket.url, "wss://test.invalid/api/timekeeping");
  socket.readyState = FakeWebSocket.OPEN;
  socket.onopen({});
  assert.deepEqual(socket.sent, [{ GetTimestrip: null }]);
  assert.equal(icons.at(-1), "sap-icon://connected");

  socket.onmessage({ data: JSON.stringify({ TimeStrip: { time_stamps: [{ time: "existing" }] } }) });
  socket.onmessage({ data: JSON.stringify({ Timestamp: { timestamp: { time: "added" } } }) });
  assert.deepEqual(
    Array.from(controller.models.get("timestrip").getData(), (timestamp) => timestamp.time),
    ["added", "existing"]
  );
  socket.onmessage({ data: JSON.stringify({ AquariusHeats: { heats: [{ id: 7 }] } }) });
  assert.equal(controller.models.get("aquariusHeats").getData()[0].id, 7);
  socket.onmessage({ data: JSON.stringify({ HeatsReadyToStart: { heats: [{ id: 8 }] } }) });
  assert.equal(controller.models.get("heats").getData()[0].id, 8);

  socket.readyState = FakeWebSocket.CLOSED;
  socket.onclose({});
  assert.equal(controller.socket, undefined);
  assert.equal(icons.at(-1), "sap-icon://disconnected");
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
        if (id === "sap/ui/Device") return { support: { touch: false } };
        if (id === "sap/ui/core/IconPool") return { registerFont() {} };
        if (id === "./controller/HeatsTable.controller") return { HEAT_MODEL: "heat", HEAT_NAV_MODEL: "heatNav" };
        if (id === "./controller/RacesTable.controller") return { RACE_MODEL: "race", RACE_NAV_MODEL: "raceNav" };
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

test("component destruction detaches its unload handler and preserves other live component instances", async () => {
  const Component = loadComponent();
  const first = new Component();
  const second = new Component();
  // Exercise initialization and cleanup without starting unrelated backend requests.
  first.bootstrap = second.bootstrap = async () => {};
  first.init();
  second.init();
  const firstHandler = first.beforeUnloadListener;
  const secondHandler = second.beforeUnloadListener;
  assert.notEqual(firstHandler, secondHandler);
  let prevented = 0;
  firstHandler({ preventDefault: () => prevented++ });
  assert.equal(prevented, 1);
  first.exit();
  assert.equal(first.baseExitCalls, 1);
  assert.equal(browserListeners.get("beforeunload").has(firstHandler), false);
  assert.equal(browserListeners.get("beforeunload").has(secondHandler), true);
  secondHandler({ preventDefault: () => prevented++ });
  assert.equal(prevented, 2);
  second.exit();
  assert.equal(browserListeners.get("beforeunload").has(secondHandler), false);
  first.exit(); // Repeated removal must not affect another instance or require a retained callback.
  await setImmediate();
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
  assert.equal(component.init(), undefined, "the UI5 lifecycle hook must stay synchronous");
  assert.deepEqual(steps, ["backend"]);
  resolve(resolved);
  await setImmediate();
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
    opens: 0,
    addStyleClass() {},
    insertFilterItem(item, index) {
      this.items.splice(index, 0, item);
      this.inserted.push(item);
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
  assert.equal(new Set(dialog.items.map((item) => item.getKey())).size, dialog.items.length, "no duplicate categories");
  for (const item of staticItems) assert.ok(dialog.items.includes(item), "static filters are preserved");
  for (const [key, choices] of Object.entries(expected)) {
    const category = dialog.items.find((item) => item.getKey() === key);
    assert.ok(category, key);
    assert.deepEqual(
      Array.from(category.items, (item) => item.getKey()),
      choices,
      key
    );
    assert.ok(
      category.items.every((item) => item.settings.text),
      `choice labels for ${key}`
    );
  }
}

for (const name of ["RacesTable", "HeatsTable"]) {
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
    const fixture = filterFixture(name, { filtersLoader: () => ({ boatClasses: [filterOptions.boatClasses[0]] }) });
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
  const event = { getParameter: () => ({ heatId: 47 }) };
  assert.equal(controller.routes.get(Routes.HeatDetails)(event), undefined);
  event.getParameter = () => {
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
  const event = { getParameter: () => ({ clubId: 7 }) };
  assert.equal(controller.routes.get(Routes.ClubAthletes)(event), undefined);
  event.getParameter = () => {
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
    controller.routes.get(clubId === undefined ? Routes.Athletes : Routes.ClubAthletes)({
      getParameter: () => (clubId === undefined ? {} : { clubId: String(clubId) })
    });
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
    for (const name of ["timestrip", "aquariusHeats", "bibs"]) {
      assert.equal(controller.models.get(name).iSizeLimit, 100, `${name} must keep its own limit`);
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
  for (const name of ["AthletesTable", "ClubsTable", "HeatsTable", "RacesTable", "Timekeeping"]) {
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
