import { createSuggestionIndex, attachEntityCombobox } from '../shell/entity-combobox.mjs';
import { airportAliasMap, airportSuggestionRows, airlineSuggestionRows, aircraftSuggestionRows } from '../domain/suggestions.mjs';
import { activeAircraftRegistry, activeAirlineRegistry } from '../domain/registry.mjs';

// Cache only immutable public reference tables. Never retain an input, a
// search term or a flight across editor mounts.
const cache = new WeakMap();
function indexFor(source, build) {
  if (!cache.has(source)) cache.set(source, createSuggestionIndex(build()));
  return cache.get(source);
}

export function connectSearch({ controls, airports, airportNames, loadRegistries, say }) {
  const byAirport = () => indexFor(airports, () => airportSuggestionRows(airports, airportAliasMap(airportNames)));
  const byAirline = dimension => () => {
    const registry = activeAirlineRegistry(dimension);
    return indexFor(registry, () => airlineSuggestionRows(registry.entities));
  };
  const byAircraft = () => {
    const registry = activeAircraftRegistry();
    return indexFor(registry, () => aircraftSuggestionRows(registry.entities));
  };
  const fields = [
    ['from', byAirport], ['to', byAirport],
    ['marketingCarrier', byAirline('marketing')], ['operatingCarrier', byAirline('operating')],
    ['aircraftPlanned', byAircraft], ['aircraftActual', byAircraft],
  ];
  const widgets = fields.map(([name, getIndex]) => {
    const input = controls.get(name);
    const widget = attachEntityCombobox(input, { getIndex, limit: 8, label: say('匹配结果', 'Matches') });
    if (document.activeElement === input) widget.open();
    return widget;
  });
  let disposed = false;
  // Refresh at most once and only for the registry-backed fields. Pack
  // failure leaves the built-in catalogue and manual code entry usable.
  loadRegistries().then(() => {
    if (!disposed) for (const widget of widgets.slice(2)) widget.refresh();
  }).catch(() => {});
  return () => {
    disposed = true;
    for (const widget of widgets) widget.dispose();
  };
}
