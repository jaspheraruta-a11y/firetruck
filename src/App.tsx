import { useEffect, useRef, useState, useCallback } from 'react';
import maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import { createClient } from '@supabase/supabase-js';
import { Target, AlertTriangle, WifiOff, Flame, MapPin, Clock, Gauge, Navigation, RotateCcw, Layers } from 'lucide-react';

// ─── CONFIGURATION ───────────────────────────────────────────────────────────
const SUPABASE_URL = import.meta.env.VITE_SUPABASE_URL as string;
const SUPABASE_KEY = import.meta.env.VITE_SUPABASE_ANON_KEY as string;
const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);

const TRUCK_ID = 'VALENCIA-ENGINE-01';
const BFP_HQ   = { lng: 125.0930, lat: 7.9070 }; // Valencia BFP HQ fallback

// OSRM public routing API
const OSRM_URL = 'https://router.project-osrm.org/route/v1/driving';
const DEFAULT_TILT = 68;
const MAX_TILT = 70;

// ─── TYPES ────────────────────────────────────────────────────────────────────
interface FireAlert {
  id: number;
  device_id: number;
  location_id: number;
  alert_level: 'low' | 'medium' | 'high' | 'critical';
  status: string;
  triggered_at: string;
  locations: {
    id: number;
    location_name: string;
    address: string;
    latitude: number;
    longitude: number;
  } | null;
}

// ─── HELPERS ─────────────────────────────────────────────────────────────────
function decodePolyline(encoded: string): [number, number][] {
  let index = 0, lat = 0, lng = 0;
  const coords: [number, number][] = [];
  while (index < encoded.length) {
    let b: number, shift = 0, result = 0;
    do { b = encoded.charCodeAt(index++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
    lat += result & 1 ? ~(result >> 1) : result >> 1;
    shift = 0; result = 0;
    do { b = encoded.charCodeAt(index++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
    lng += result & 1 ? ~(result >> 1) : result >> 1;
    coords.push([lng / 1e5, lat / 1e5]);
  }
  return coords;
}

function haversineKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }) {
  const R = 6371;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLng = ((b.lng - a.lng) * Math.PI) / 180;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos((a.lat * Math.PI) / 180) * Math.cos((b.lat * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.asin(Math.sqrt(h));
}

/** Initial bearing from `from` to `to`, degrees 0–360 (clockwise from north). */
function bearingBetweenDeg(from: { lat: number; lng: number }, to: { lat: number; lng: number }) {
  const φ1 = (from.lat * Math.PI) / 180;
  const φ2 = (to.lat * Math.PI) / 180;
  const Δλ = ((to.lng - from.lng) * Math.PI) / 180;
  const y = Math.sin(Δλ) * Math.cos(φ2);
  const x = Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ);
  const θ = (Math.atan2(y, x) * 180) / Math.PI;
  return ((θ % 360) + 360) % 360;
}

function isCordovaApp(): boolean {
  return typeof window !== 'undefined' && !!(window as Window & { cordova?: unknown }).cordova;
}

/** Cordova / narrow WebView: lighten GPU load (no dash animation, optional no 3D buildings). */
function shouldReduceMapGpuLoad(): boolean {
  return isCordovaApp() || (typeof window !== 'undefined' && window.innerWidth <= 768);
}

function routeLineCoordsValid(coords: [number, number][]): boolean {
  if (coords.length < 2) return false;
  return coords.every(([lng, lat]) => Number.isFinite(lng) && Number.isFinite(lat));
}

const ALERT_COLOR: Record<string, string> = {
  critical: '#ff2244',
  high:     '#ff6600',
  medium:   '#ffaa00',
  low:      '#ffdd00',
};

// ─── COMPONENT ───────────────────────────────────────────────────────────────
const App = () => {
  const mapContainer = useRef<HTMLDivElement>(null);
  const map          = useRef<maplibregl.Map | null>(null);
  const truckMarker  = useRef<maplibregl.Marker | null>(null);
  const fireMarkers  = useRef<Map<number, maplibregl.Marker>>(new Map());
  const shouldAutoFocusRoute = useRef(true);
  const shouldKeepTruckCentered = useRef(false);
  const lastFocusedAlertId = useRef<number | null>(null);

  // Always-current refs so the 3-second interval never reads stale state
  const truckPosRef  = useRef(BFP_HQ);
  const headingRef   = useRef<number | null>(null);
  const lastRouteAtRef = useRef(0);
  const lastRouteFromRef = useRef<{ lat: number; lng: number } | null>(null);
  const headingUiLastUpdateRef = useRef(0);
  const pitchUiLastUpdateRef = useRef(0);
  const filteredHeadingRef = useRef<number | null>(null);
  const lastGpsForBearingRef = useRef<{ lat: number; lng: number } | null>(null);

  const [truckPos, setTruckPos]     = useState(BFP_HQ);
  const [speed, setSpeed]           = useState(0);
  const [gpsError, setGpsError]     = useState<string | null>(null);
  const [alerts, setAlerts]         = useState<FireAlert[]>([]);
  const [activeAlert, setActiveAlert] = useState<FireAlert | null>(null);
  const [routeInfo, setRouteInfo]   = useState<{ distKm: number; etaMin: number } | null>(null);
  const [mapReady, setMapReady]     = useState(false);
  const [mapInitError, setMapInitError] = useState<string | null>(null);
  const [bearing, setBearing]       = useState(0);
  const [pitch, setPitch]           = useState(68);
  const [is3D, setIs3D]             = useState(true);
  const [arrivedFired, setArrivedFired] = useState<number | null>(null); // alert id last announced
  const [isMobile, setIsMobile]     = useState(() => window.innerWidth <= 768);

  const normalizeBearing = (value: number) => ((value % 360) + 360) % 360;
  const bearingDelta = (a: number, b: number) => {
    const diff = Math.abs(normalizeBearing(a) - normalizeBearing(b));
    return Math.min(diff, 360 - diff);
  };
  const smoothHeading = (nextRawHeading: number, alpha = 0.2) => {
    const prev = filteredHeadingRef.current;
    if (prev === null) {
      const normalized = normalizeBearing(nextRawHeading);
      filteredHeadingRef.current = normalized;
      return normalized;
    }
    // Smooth in shortest angular direction, even across 359° -> 0° wrap.
    const delta = ((nextRawHeading - prev + 540) % 360) - 180;
    const smoothed = normalizeBearing(prev + delta * alpha);
    filteredHeadingRef.current = smoothed;
    return smoothed;
  };

  // ── Voice guide ────────────────────────────────────────────────────────────
  const speak = (text: string) => {
    const u = new SpeechSynthesisUtterance(text);
    u.rate = 0.9; u.pitch = 1.1;
    window.speechSynthesis.speak(u);
  };

  // ── Fetch fire_alerts joined with locations ────────────────────────────────
  const fetchAlerts = useCallback(async () => {
    const { data, error } = await supabase
      .from('fire_alerts')
      .select('*, locations(*)')
      .in('status', ['active', 'responding'])
      .order('triggered_at', { ascending: false });

    if (error) { console.error('fetch alerts:', error); return; }
    const raw = (data as FireAlert[]) ?? [];
    const rows = raw.map((row) => {
      const locRaw = row.locations as FireAlert['locations'] | FireAlert['locations'][] | null | undefined;
      const loc = Array.isArray(locRaw) ? locRaw[0] ?? null : locRaw;
      if (!loc) return { ...row, locations: null };
      return {
        ...row,
        locations: {
          ...loc,
          latitude: Number(loc.latitude),
          longitude: Number(loc.longitude),
        },
      };
    });
    setAlerts(rows);
    // Pick the most recent active/responding alert as the primary target
    setActiveAlert(rows[0] ?? null);
  }, []);

  // ── Draw / update route on map ─────────────────────────────────────────────
  const drawRoute = useCallback(async (
    from: { lat: number; lng: number },
    to:   { lat: number; lng: number }
  ) => {
    if (!map.current || !mapReady) return;

    const fromN = { lat: Number(from.lat), lng: Number(from.lng) };
    const toN = { lat: Number(to.lat), lng: Number(to.lng) };
    if (![fromN.lat, fromN.lng, toN.lat, toN.lng].every(Number.isFinite)) {
      console.warn('drawRoute: invalid from/to coordinates');
      return;
    }

    const reduceGpu = shouldReduceMapGpuLoad();
    const m = map.current;

    const upsertSource = (id: string, data: GeoJSON.Feature<GeoJSON.LineString>) => {
      if (m.getSource(id)) {
        (m.getSource(id) as maplibregl.GeoJSONSource).setData(data);
      } else {
        m.addSource(id, { type: 'geojson', data });
      }
    };

    const applyRouteGeometry = (coords: [number, number][], distKm: number, etaMin: number) => {
      if (!routeLineCoordsValid(coords)) {
        console.warn('drawRoute: invalid line coordinates');
        setRouteInfo({ distKm: Math.round(haversineKm(fromN, toN) * 10) / 10, etaMin: 0 });
        if (shouldAutoFocusRoute.current) {
          try {
            m.easeTo({
              center: [(fromN.lng + toN.lng) / 2, (fromN.lat + toN.lat) / 2],
              zoom: isMobile ? 14 : 15,
              duration: 600,
            });
          } catch {
            /* ignore */
          }
          shouldAutoFocusRoute.current = false;
        }
        return;
      }

      setRouteInfo({ distKm: Math.round(distKm * 10) / 10, etaMin });

      const geojson: GeoJSON.Feature<GeoJSON.LineString> = {
        type: 'Feature',
        properties: {},
        geometry: { type: 'LineString', coordinates: coords },
      };

      upsertSource('route-glow2', geojson);
      if (!m.getLayer('route-glow2-layer')) {
        m.addLayer({
          id: 'route-glow2-layer',
          type: 'line',
          source: 'route-glow2',
          layout: { 'line-join': 'round', 'line-cap': 'round' },
          paint: { 'line-color': '#00d4ff', 'line-width': 28, 'line-opacity': 0.06 },
        });
      }

      upsertSource('route-glow', geojson);
      if (!m.getLayer('route-glow-layer')) {
        m.addLayer({
          id: 'route-glow-layer',
          type: 'line',
          source: 'route-glow',
          layout: { 'line-join': 'round', 'line-cap': 'round' },
          paint: { 'line-color': '#00d4ff', 'line-width': 14, 'line-opacity': 0.18 },
        });
      }

      upsertSource('route-outline', geojson);
      if (!m.getLayer('route-outline-layer')) {
        m.addLayer({
          id: 'route-outline-layer',
          type: 'line',
          source: 'route-outline',
          layout: { 'line-join': 'round', 'line-cap': 'round' },
          paint: { 'line-color': '#ffffff', 'line-width': 7, 'line-opacity': 0.22 },
        });
      }

      upsertSource('route', geojson);
      if (!m.getLayer('route-layer')) {
        m.addLayer({
          id: 'route-layer',
          type: 'line',
          source: 'route',
          layout: { 'line-join': 'round', 'line-cap': 'round' },
          paint: { 'line-color': '#00d4ff', 'line-width': 4, 'line-opacity': 0.95 },
        });
      }

      if ((window as unknown as { _routeDashAnim?: ReturnType<typeof setInterval> })._routeDashAnim) {
        clearInterval((window as unknown as { _routeDashAnim: ReturnType<typeof setInterval> })._routeDashAnim);
        (window as unknown as { _routeDashAnim?: ReturnType<typeof setInterval> })._routeDashAnim = undefined;
      }

      if (reduceGpu) {
        if (m.getLayer('route-dash-layer')) {
          m.removeLayer('route-dash-layer');
          if (m.getSource('route-dash')) m.removeSource('route-dash');
        }
      } else {
        upsertSource('route-dash', geojson);
        if (!m.getLayer('route-dash-layer')) {
          m.addLayer({
            id: 'route-dash-layer',
            type: 'line',
            source: 'route-dash',
            layout: { 'line-join': 'round', 'line-cap': 'round' },
            paint: {
              'line-color': '#ffffff',
              'line-width': 3,
              'line-opacity': 0.85,
              'line-dasharray': [0, 4, 3, 4],
            },
          });
        }

        let dashStep = 0;
        const dashPatterns = [
          [0, 4, 3, 4],
          [1, 4, 2, 4],
          [2, 4, 1, 4],
          [3, 4, 0, 4],
          [4, 3, 4, 0],
          [4, 2, 4, 1],
          [4, 1, 4, 2],
          [4, 0, 4, 3],
        ];
        (window as unknown as { _routeDashAnim?: ReturnType<typeof setInterval> })._routeDashAnim = setInterval(() => {
          if (!m.getLayer('route-dash-layer')) return;
          m.setPaintProperty(
            'route-dash-layer',
            'line-dasharray',
            dashPatterns[dashStep % dashPatterns.length] as [number, number, number, number]
          );
          dashStep++;
        }, 90);
      }

      if (shouldAutoFocusRoute.current) {
        const lngs = coords.map(c => c[0]);
        const lats = coords.map(c => c[1]);
        const pad = isMobile ? 42 : 80;
        const pitchFocus = reduceGpu ? Math.min(24, m.getPitch()) : (isMobile ? 24 : 45);
        try {
          const sw: [number, number] = [Math.min(...lngs) - 0.003, Math.min(...lats) - 0.003];
          const ne: [number, number] = [Math.max(...lngs) + 0.003, Math.max(...lats) + 0.003];
          if (![...sw, ...ne].every(Number.isFinite)) {
            throw new Error('non-finite bounds');
          }
          m.fitBounds([sw, ne], { padding: pad, pitch: pitchFocus, duration: 1000 });
        } catch (e) {
          console.warn('fitBounds failed, using center fallback:', e);
          m.easeTo({
            center: [(fromN.lng + toN.lng) / 2, (fromN.lat + toN.lat) / 2],
            zoom: isMobile ? 14 : 15,
            duration: 600,
            pitch: pitchFocus,
          });
        }
        shouldAutoFocusRoute.current = false;
      }
    };

    try {
      const url = `${OSRM_URL}/${fromN.lng},${fromN.lat};${toN.lng},${toN.lat}?overview=full&geometries=polyline`;
      const res = await fetch(url);
      const json = await res.json();

      const fallbackLine: [number, number][] = [[fromN.lng, fromN.lat], [toN.lng, toN.lat]];
      const fallbackDist = haversineKm(fromN, toN);

      if (json.code !== 'Ok' || !json.routes?.length) {
        applyRouteGeometry(fallbackLine, fallbackDist, 0);
        return;
      }

      const route = json.routes[0];
      let coords = decodePolyline(route.geometry);
      if (!routeLineCoordsValid(coords)) {
        coords = fallbackLine;
      }
      const distKm = route.distance / 1000;
      const etaMin = Math.ceil(route.duration / 60);
      applyRouteGeometry(coords, distKm, etaMin);
    } catch (e) {
      console.error('OSRM route error:', e);
      const fallbackLine: [number, number][] = [[fromN.lng, fromN.lat], [toN.lng, toN.lat]];
      if (routeLineCoordsValid(fallbackLine)) {
        try {
          applyRouteGeometry(fallbackLine, haversineKm(fromN, toN), 0);
        } catch (inner) {
          console.error('drawRoute fallback apply failed:', inner);
          setRouteInfo({ distKm: Math.round(haversineKm(fromN, toN) * 10) / 10, etaMin: 0 });
        }
      } else {
        setRouteInfo({ distKm: Math.round(haversineKm(fromN, toN) * 10) / 10, etaMin: 0 });
      }
    }
  }, [mapReady, isMobile]);

  // ── Update fire markers on map ─────────────────────────────────────────────
  const syncFireMarkers = useCallback((rows: FireAlert[]) => {
    if (!map.current || !mapReady) return;

    // Remove stale markers
    fireMarkers.current.forEach((marker, id) => {
      if (!rows.find(r => r.id === id)) { marker.remove(); fireMarkers.current.delete(id); }
    });

    rows.forEach(alert => {
      const loc = alert.locations;
      if (!loc) return;
      const color = ALERT_COLOR[alert.alert_level] ?? '#ff2244';

      const lngN = Number(loc.longitude);
      const latN = Number(loc.latitude);
      if (fireMarkers.current.has(alert.id)) {
        fireMarkers.current.get(alert.id)!.setLngLat([lngN, latN]);
        return;
      }

      // ── Build the fire marker element ────────────────────────────────────
      // IMPORTANT: Do NOT apply transform-based animations directly on `el`
      // because MapLibre uses transform:translate() on the marker element for
      // positioning. Any animation that sets `transform` on el will override it.
      const NS = 'http://www.w3.org/2000/svg';

      // Root wrapper — no animations, no transform, just a size container
      const el = document.createElement('div');
      el.className = 'fire-marker';
      el.style.cssText = `
        position:relative;
        width:44px;
        height:54px;
        display:flex;
        flex-direction:column;
        align-items:center;
        cursor:pointer;
      `;

      // Pulsing halo ring (uses scale only, no translate — safe inside el)
      const halo = document.createElement('div');
      halo.style.cssText = `
        position:absolute;
        top:0;left:0;right:0;
        width:44px;height:44px;
        border-radius:50%;
        border:2px solid ${color};
        opacity:0;
        animation:fire-halo 1.8s ease-out infinite;
        pointer-events:none;
      `;
      el.appendChild(halo);

      // Circle background — animation lives HERE, not on el
      const circle = document.createElement('div');
      circle.style.cssText = `
        width:44px;height:44px;
        border-radius:50%;
        background:radial-gradient(circle at 50% 40%, ${color}cc 0%, ${color}88 60%, ${color}44 100%);
        border:2px solid ${color};
        box-shadow:0 0 12px ${color}, 0 0 28px ${color}88;
        display:flex;align-items:center;justify-content:center;
        flex-shrink:0;
        animation:fire-circle-pulse 1.4s ease-in-out infinite;
      `;

      // Flame SVG inside circle
      const svg = document.createElementNS(NS, 'svg');
      svg.setAttribute('width', '26');
      svg.setAttribute('height', '26');
      svg.setAttribute('viewBox', '0 0 32 32');
      svg.style.cssText = 'display:block;overflow:visible;';

      const outerFlame = document.createElementNS(NS, 'path');
      outerFlame.setAttribute('d', 'M16 3 C13.5 9 10 12 10 17 a6 6 0 0 0 12 0 c0-1.2-.2-2.2-.5-3 C19.5 15 18 13.5 18 10.5 c1.5 2.5 4 4 4 7.5 a7 7 0 0 1-14 0 C8 12.5 12 7.5 16 3 z');
      outerFlame.setAttribute('fill', '#ffffff');
      svg.appendChild(outerFlame);

      const innerFlame = document.createElementNS(NS, 'path');
      innerFlame.setAttribute('d', 'M16 11 C14.8 13.5 14 15 14 17.5 a2 2 0 0 0 4 0 c0-.7-.12-1.3-.3-1.8 C17.2 16.5 17 15.5 17 14.2 c.8 1.2 1.8 1.8 1.8 3.3 a2.5 2.5 0 0 1-5 0 C13.8 14.5 14.8 12.5 16 11 z');
      innerFlame.setAttribute('fill', color);
      innerFlame.setAttribute('opacity', '0.9');
      svg.appendChild(innerFlame);

      circle.appendChild(svg);
      el.appendChild(circle);

      // Pin tail
      const tail = document.createElement('div');
      tail.style.cssText = `
        width:0;height:0;
        border-left:8px solid transparent;
        border-right:8px solid transparent;
        border-top:10px solid ${color};
      `;
      el.appendChild(tail);

      const popup = new maplibregl.Popup({ offset: [0, -54], className: 'fire-popup' })
        .setHTML(`
          <div style="background:#1a0a0a;border:1px solid ${color};border-radius:10px;padding:12px;min-width:200px;color:#fff;">
            <p style="margin:0 0 4px;font-size:11px;color:${color};font-weight:700;text-transform:uppercase;letter-spacing:.08em;">${alert.alert_level} • ${alert.status}</p>
            <p style="margin:0 0 6px;font-size:15px;font-weight:800;">${loc.location_name}</p>
            <p style="margin:0;font-size:11px;color:#aaa;line-height:1.4;">${loc.address}</p>
          </div>
        `);

      const m = new maplibregl.Marker({ element: el, anchor: 'bottom' })
        .setLngLat([lngN, latN])
        .setPopup(popup)
        .addTo(map.current!);

      fireMarkers.current.set(alert.id, m);

    });
  }, [mapReady]);

  // ── Initialize map ─────────────────────────────────────────────────────────
  useEffect(() => {
    if (!mapContainer.current || map.current) return;

    let m: maplibregl.Map;
    try {
      m = new maplibregl.Map({
        container: mapContainer.current,
        style: 'https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json',
        center: [BFP_HQ.lng, BFP_HQ.lat],
        zoom: 15,
        pitch: DEFAULT_TILT,
        maxPitch: MAX_TILT,
        bearing: 0,
      });
    } catch (e) {
      console.error('MapLibre init failed (WebGL or container):', e);
      setMapInitError('Map could not start. WebGL may be disabled or unavailable in this WebView.');
      return;
    }

    map.current = m;

    m.addControl(new maplibregl.NavigationControl(), 'top-right');

    // Truck marker — blue pulsing dot
    const truckEl = document.createElement('div');
    truckEl.className = 'truck-marker';
    truckEl.innerHTML = `
      <div class="dot-pulse-wrapper">
        <div class="dot-ring dot-ring-3"></div>
        <div class="dot-ring dot-ring-2"></div>
        <div class="dot-ring dot-ring-1"></div>
        <div class="dot-core"></div>
        <div class="dot-label">BFP</div>
      </div>`;

    truckMarker.current = new maplibregl.Marker({ element: truckEl, anchor: 'center' })
      .setLngLat([BFP_HQ.lng, BFP_HQ.lat])
      .addTo(m);

    m.on('load', () => {
      const mapInstance = map.current!;
      const reduceGpu = shouldReduceMapGpuLoad();

      // ── 3-D buildings from OSM via a public vector tile source ─────────────
      if (!reduceGpu && !mapInstance.getSource('openmaptiles')) {
        mapInstance.addSource('openmaptiles', {
          type: 'vector',
          url: 'https://api.maptiler.com/tiles/v3/tiles.json?key=get_your_own_OpIi9ZULNHzrESv6T2vL',
          // Fallback: use Protomaps free OSM tiles (no key needed)
        });
      }

      // Add 3D building layer using the style's existing sources
      // CartoGL dark-matter already has building data — we add fill-extrusion on top
      const addBuildings = () => {
        if (reduceGpu) return;
        if (mapInstance.getLayer('3d-buildings')) return;

        // Find a symbol layer to insert below so labels stay on top
        const layers = mapInstance.getStyle().layers;
        let firstSymbol: string | undefined;
        for (const layer of layers) {
          if (layer.type === 'symbol') { firstSymbol = layer.id; break; }
        }

        // Try using the style's existing building source
        const sources = mapInstance.getStyle().sources;
        const buildingSource = Object.keys(sources).find(k =>
          k === 'carto' || k === 'openmaptiles' || k === 'composite'
        );

        if (buildingSource) {
          const sourceLayer = buildingSource === 'carto' ? 'building' : 'building';
          mapInstance.addLayer({
            id: '3d-buildings',
            source: buildingSource,
            'source-layer': sourceLayer,
            type: 'fill-extrusion',
            minzoom: 13,
            paint: {
              'fill-extrusion-color': [
                'interpolate', ['linear'],
                ['coalesce', ['get', 'render_height'], ['get', 'height'], 0],
                0,   '#0d1f35',
                10,  '#112233',
                30,  '#0e2a44',
                60,  '#0a2255',
                100, '#061b44',
                200, '#050f33',
              ],
              'fill-extrusion-height': [
                'coalesce', ['get', 'render_height'], ['get', 'height'], 5
              ],
              'fill-extrusion-base': [
                'coalesce', ['get', 'render_min_height'], ['get', 'min_height'], 0
              ],
              'fill-extrusion-opacity': 0.82,
            },
          }, firstSymbol);

          // Building edge highlight for neon effect
          mapInstance.addLayer({
            id: '3d-buildings-edge',
            source: buildingSource,
            'source-layer': sourceLayer,
            type: 'fill-extrusion',
            minzoom: 14,
            paint: {
              'fill-extrusion-color': '#00d4ff',
              'fill-extrusion-height': [
                'coalesce', ['get', 'render_height'], ['get', 'height'], 5
              ],
              'fill-extrusion-base': [
                'coalesce', ['get', 'render_min_height'], ['get', 'min_height'], 0
              ],
              'fill-extrusion-opacity': 0.04,
            },
          }, firstSymbol);
        }
      };

      addBuildings();
      setMapReady(true);
    });

    m.on('pitch', () => {
      const now = Date.now();
      if (now - pitchUiLastUpdateRef.current < 100) return;
      pitchUiLastUpdateRef.current = now;
      setPitch(Math.round(map.current!.getPitch()));
    });

    const disableAutoFocus = () => {
      shouldAutoFocusRoute.current = false;
      shouldKeepTruckCentered.current = false;
    };
    m.on('dragstart', disableAutoFocus);
    m.on('zoomstart', disableAutoFocus);
    m.on('rotatestart', disableAutoFocus);
    m.on('pitchstart', disableAutoFocus);
    m.on('mousedown', disableAutoFocus);

    return () => {
      m.off('dragstart', disableAutoFocus);
      m.off('zoomstart', disableAutoFocus);
      m.off('rotatestart', disableAutoFocus);
      m.off('pitchstart', disableAutoFocus);
      m.off('mousedown', disableAutoFocus);
      if ((window as any)._routeDashAnim) clearInterval((window as any)._routeDashAnim);
      m.remove();
      map.current = null;
    };
  }, []);

  useEffect(() => {
    const onResize = () => setIsMobile(window.innerWidth <= 768);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  useEffect(() => {
    const handleOrientationChange = () => {
      map.current?.resize();
    };

    handleOrientationChange();
    window.addEventListener('orientationchange', handleOrientationChange);
    window.addEventListener('resize', handleOrientationChange);
    try {
      window.screen?.orientation?.addEventListener?.('change', handleOrientationChange);
    } catch {
      /* Some WebViews throw when touching screen.orientation */
    }

    return () => {
      window.removeEventListener('orientationchange', handleOrientationChange);
      window.removeEventListener('resize', handleOrientationChange);
      try {
        window.screen?.orientation?.removeEventListener?.('change', handleOrientationChange);
      } catch {
        /* ignore */
      }
    };
  }, []);

  // ── GPS watch — updates state + ref on every position event ─────────────
  useEffect(() => {
    const geo = navigator.geolocation;
    if (!geo) {
      setGpsError('Geolocation is not available in this browser or WebView. Enable the Geolocation plugin if using Cordova.');
      return;
    }

    let watchId: number | undefined;
    try {
      watchId = geo.watchPosition(
      (pos) => {
        const { latitude, longitude, heading, speed: spd } = pos.coords;
        const newPos = { lat: latitude, lng: longitude };
        truckPosRef.current = newPos;

        let smoothedHeading: number | null =
          typeof heading === 'number' && Number.isFinite(heading) ? smoothHeading(heading) : null;

        const prevFix = lastGpsForBearingRef.current;
        const movedKm = prevFix ? haversineKm(prevFix, newPos) : 0;
        const speedMps = spd ?? 0;
        if (smoothedHeading === null && prevFix && movedKm > 0.004 && speedMps > 0.5) {
          smoothedHeading = smoothHeading(bearingBetweenDeg(prevFix, newPos));
        }
        lastGpsForBearingRef.current = newPos;

        headingRef.current = smoothedHeading;
        setTruckPos(newPos);
        setSpeed(Math.round((spd ?? 0) * 3.6));
        setGpsError(null);
        truckMarker.current?.setLngLat([longitude, latitude]);

        if (shouldKeepTruckCentered.current && map.current) {
          const bearingTarget = typeof smoothedHeading === 'number' ? smoothedHeading : null;
          const curBearing = map.current.getBearing();
          const bearingOk =
            bearingTarget !== null && bearingDelta(curBearing, bearingTarget) >= 1.5;
          map.current.easeTo({
            center: [longitude, latitude],
            ...(bearingOk ? { bearing: bearingTarget } : {}),
            duration: bearingOk ? 240 : 320,
            easing: (t) => t,
          });
        }
      },
      (err) => {
        if (err.code === 1) setGpsError('GPS access denied. Enable location permissions.');
        else if (err.code === 2) setGpsError('GPS signal unavailable. Check your device.');
        else setGpsError('GPS error. Tracking offline.');
      },
      { enableHighAccuracy: true, maximumAge: 0, timeout: 10000 }
    );
    } catch (e) {
      console.error('Geolocation watch failed:', e);
      setGpsError('Could not start GPS. Check app permissions.');
      return;
    }
    return () => {
      if (watchId !== undefined) geo.clearWatch(watchId);
    };
  }, []);

  // ── 3-second location heartbeat → truck_locations table ──────────────────
  // Runs independently of GPS callback frequency; uses latest ref values.
  useEffect(() => {
    const pushLocation = async () => {
      const { lat, lng } = truckPosRef.current;
      try {
        const { error } = await supabase.from('truck_locations').upsert(
          {
            truck_id:   TRUCK_ID,
            latitude:   lat,
            longitude:  lng,
            heading:    headingRef.current,
            status:     'on_duty',
            updated_at: new Date().toISOString(),
          },
          { onConflict: 'truck_id' }
        );
        if (error) console.error('[truck_locations] upsert error:', error.message);
      } catch (e) {
        console.error('[truck_locations] network error:', e);
      }
    };

    // Push immediately on mount, then every 3 seconds
    pushLocation();
    const intervalId = setInterval(pushLocation, 3000);
    return () => clearInterval(intervalId);
  }, []); // runs once; reads from refs — no stale-closure issue

  // ── Initial fetch + real-time subscription ─────────────────────────────────
  useEffect(() => {
    fetchAlerts();

    const channel = supabase
      .channel('fire-alerts-realtime')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'fire_alerts' }, () => {
        fetchAlerts();
      })
      .subscribe();

    return () => { supabase.removeChannel(channel); };
  }, [fetchAlerts]);

  // ── Sync markers + route whenever alerts or truck position change ──────────
  useEffect(() => {
    if (!mapReady) return;
    syncFireMarkers(alerts);
  }, [alerts, mapReady, syncFireMarkers]);

  useEffect(() => {
    if (!mapReady || !activeAlert?.locations) return;
    if (activeAlert.id !== lastFocusedAlertId.current) {
      shouldAutoFocusRoute.current = true;
      shouldKeepTruckCentered.current = true;
      lastFocusedAlertId.current = activeAlert.id;
      lastRouteAtRef.current = 0;
      lastRouteFromRef.current = null;
    }
    const lat = Number(activeAlert.locations.latitude);
    const lng = Number(activeAlert.locations.longitude);
    if (![lat, lng].every(Number.isFinite)) return;
    const now = Date.now();
    const lastFrom = lastRouteFromRef.current;
    const movedKm = lastFrom ? haversineKm(lastFrom, truckPos) : Number.POSITIVE_INFINITY;
    const enoughTimePassed = now - lastRouteAtRef.current > 4500;
    const movedEnough = movedKm > 0.06; // 60m

    if (enoughTimePassed || movedEnough || shouldAutoFocusRoute.current) {
      lastRouteAtRef.current = now;
      lastRouteFromRef.current = truckPos;
      drawRoute(truckPos, { lat, lng });
    }
  }, [activeAlert, truckPos, mapReady, drawRoute]);

  // ── Recenter ───────────────────────────────────────────────────────────────
  const handleRecenter = () => {
    const forwardBearing = headingRef.current ?? filteredHeadingRef.current ?? 0;
    shouldAutoFocusRoute.current = true;
    shouldKeepTruckCentered.current = true;
    map.current?.flyTo({
      center: [truckPos.lng, truckPos.lat],
      zoom: isMobile ? 16 : 17,
      pitch: DEFAULT_TILT,
      bearing: forwardBearing,
      speed: 1.5
    });
    setBearing(Math.round(forwardBearing));
    speak('Recalibrating view to truck position.');
  };

  // ── Reset bearing to north ─────────────────────────────────────────────────
  const handleResetNorth = () => {
    map.current?.easeTo({ bearing: 0, duration: 600 });
    setBearing(0);
  };

  // ── Toggle 2D / 3D ─────────────────────────────────────────────────────────
  const handleToggle3D = () => {
    if (!map.current) return;
    const next = !is3D;
    setIs3D(next);
    map.current.easeTo({ pitch: next ? DEFAULT_TILT : 0, duration: 800 });
    // Show/hide 3D building layers
    ['3d-buildings', '3d-buildings-edge'].forEach(id => {
      if (map.current?.getLayer(id)) {
        map.current.setLayoutProperty(id, 'visibility', next ? 'visible' : 'none');
      }
    });
    speak(next ? 'Switching to 3D view.' : 'Switching to flat map view.');
  };

  // ── Auto-arrived: fire when within 80 m of fire location ──────────────────
  useEffect(() => {
    if (!activeAlert?.locations) return;
    const { latitude, longitude } = activeAlert.locations;
    const distKm = haversineKm(truckPos, { lat: latitude, lng: longitude });
    const distM  = distKm * 1000;
    if (distM <= 80 && arrivedFired !== activeAlert.id) {
      setArrivedFired(activeAlert.id);
      const name = activeAlert.locations?.location_name ?? 'fire location';
      speak(`Arriving at ${name}. BFP units ready for deployment.`);
    }
  }, [truckPos, activeAlert, arrivedFired]);

  // ── Track map bearing (from drag-rotate or GPS heading) ───────────────────
  useEffect(() => {
    if (!mapReady || !map.current) return;
    const onRotate = () => {
      const now = Date.now();
      if (now - headingUiLastUpdateRef.current < 100) return;
      headingUiLastUpdateRef.current = now;
      setBearing(Math.round(map.current!.getBearing()));
    };
    map.current.on('rotate', onRotate);
    return () => { map.current?.off('rotate', onRotate); };
  }, [mapReady]);

  // ─── RENDER ──────────────────────────────────────────────────────────────
  const alertColor = ALERT_COLOR[activeAlert?.alert_level ?? 'critical'];

  return (
    <div style={{ position: 'relative', width: '100%', height: '100vh', background: '#05080f', overflow: 'hidden', color: '#fff', fontFamily: "'Inter','Segoe UI',sans-serif" }}>

      {/* Map */}
      <div ref={mapContainer} style={{ position: 'absolute', inset: 0 }} />

      {/* Map init failure (WebGL / WebView) */}
      {mapInitError && (
        <div style={{ position: 'absolute', top: isMobile ? 8 : 16, left: '50%', transform: 'translateX(-50%)', zIndex: 40,
          maxWidth: 'min(560px, 92vw)', padding: isMobile ? '10px 12px' : '12px 18px',
          background: 'rgba(30,20,5,0.95)', border: '1px solid #f59e0b', borderRadius: 12,
          color: '#fde68a', fontSize: isMobile ? 12 : 13, fontWeight: 600, textAlign: 'center', lineHeight: 1.45 }}>
          {mapInitError}
        </div>
      )}

      {/* GPS Error banner */}
      {gpsError && (
        <div style={{ position: 'absolute', top: isMobile ? 8 : 16, left: '50%', transform: 'translateX(-50%)', zIndex: 30,
          display: 'flex', alignItems: 'center', gap: 8,
          background: 'rgba(180,0,0,0.85)', backdropFilter: 'blur(10px)',
          border: '1px solid #ff4444', borderRadius: 12, padding: isMobile ? '6px 10px' : '8px 18px',
          fontSize: isMobile ? 11 : 13, fontWeight: 700, color: '#fdd', whiteSpace: 'nowrap', maxWidth: '92vw', overflow: 'hidden', textOverflow: 'ellipsis' }}>
          <WifiOff size={16} />
          {gpsError} — Using HQ position as fallback
        </div>
      )}

      {/* ── TOP HUD ─────────────────────────────────────────────────────── */}
      <div style={{ position: 'absolute', top: isMobile ? 52 : 20, left: isMobile ? 10 : 20, right: isMobile ? 10 : 20, zIndex: 20, pointerEvents: 'none', display: 'flex', gap: isMobile ? 8 : 14, flexWrap: 'wrap', justifyContent: 'space-between' }}>

        {/* Target card */}
        <div style={{
          background: 'rgba(5,8,15,0.82)',
          backdropFilter: 'blur(14px)',
          border: `1px solid ${alertColor}44`,
          borderRadius: 16,
          padding: isMobile ? '10px 12px' : '14px 18px',
          minWidth: isMobile ? '100%' : 260,
          width: isMobile ? '100%' : 'auto',
          boxShadow: activeAlert
            ? '0 0 14px rgba(255,34,68,0.45), 0 0 30px rgba(255,34,68,0.35), 0 0 48px rgba(255,34,68,0.2)'
            : '0 0 0 rgba(255,34,68,0)',
          animation: activeAlert ? 'corner-alert-glow 1.6s ease-in-out infinite' : 'none',
        }}>
          {activeAlert ? (
            <>
              <p style={{ margin: '0 0 4px', fontSize: 11, color: alertColor, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.1em', display: 'flex', alignItems: 'center', gap: 6 }}>
                <Flame size={13} /> {activeAlert.alert_level} alert • {activeAlert.status}
              </p>
              <h2 style={{ margin: '0 0 4px', fontSize: isMobile ? 16 : 20, fontWeight: 900, display: 'flex', alignItems: 'center', gap: 8 }}>
                <AlertTriangle size={18} color={alertColor} style={{ animation: 'blink 1s ease-in-out infinite' }} />
                {activeAlert.locations?.location_name ?? '—'}
              </h2>
              <p style={{ margin: 0, fontSize: 12, color: '#8899aa', lineHeight: 1.4 }}>
                <MapPin size={11} style={{ verticalAlign: 'middle', marginRight: 4 }} />
                {activeAlert.locations?.address ?? 'Unknown address'}
              </p>
              <p style={{ margin: '6px 0 0', fontSize: 11, color: '#556', fontStyle: 'italic' }}>
                Triggered: {new Date(activeAlert.triggered_at).toLocaleTimeString()}
              </p>
            </>
          ) : (
            <p style={{ margin: 0, color: '#4ade80', fontWeight: 700 }}>✓ No active fire alerts</p>
          )}
        </div>

        {/* Stats column */}
        <div style={{ display: 'flex', flexDirection: isMobile ? 'row' : 'column', gap: 10, width: isMobile ? '100%' : 'auto' }}>
          {/* Speed */}
          <div style={{ background: 'rgba(5,8,15,0.82)', backdropFilter: 'blur(14px)', border: '1px solid #00d4ff33', borderRadius: 14, padding: isMobile ? '8px 10px' : '10px 18px', textAlign: 'right', flex: isMobile ? 1 : 'initial' }}>
            <p style={{ margin: '0 0 2px', fontSize: 11, color: '#00d4ff', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.08em', display: 'flex', alignItems: 'center', gap: 5, justifyContent: 'flex-end' }}>
              <Gauge size={12} /> Speed
            </p>
            <p style={{ margin: 0, fontSize: isMobile ? 20 : 28, fontWeight: 900, lineHeight: 1 }}>
              {speed} <span style={{ fontSize: 12, color: '#667', fontWeight: 400 }}>km/h</span>
            </p>
          </div>

          {/* Route info */}
          {routeInfo && (
            <div style={{ background: 'rgba(5,8,15,0.82)', backdropFilter: 'blur(14px)', border: '1px solid #00d4ff33', borderRadius: 14, padding: isMobile ? '8px 10px' : '10px 18px', textAlign: 'right', flex: isMobile ? 1 : 'initial' }}>
              <p style={{ margin: '0 0 4px', fontSize: 11, color: '#00d4ff', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.08em', display: 'flex', alignItems: 'center', gap: 5, justifyContent: 'flex-end' }}>
                <Clock size={12} /> Route
              </p>
              <p style={{ margin: '0 0 2px', fontSize: 16, fontWeight: 800 }}>{routeInfo.distKm} km</p>
              <p style={{ margin: 0, fontSize: 13, color: '#fbbf24', fontWeight: 700 }}>
                ETA ~{routeInfo.etaMin} min
              </p>
            </div>
          )}
        </div>

      </div>

      {/* Active alerts list (right sidebar) */}
      {alerts.length > 1 && (
        <div style={{ position: 'absolute', top: isMobile ? 'auto' : 20, right: isMobile ? 10 : 20, bottom: isMobile ? 102 : 100, zIndex: 20, width: isMobile ? 'calc(100vw - 20px)' : 220, maxHeight: isMobile ? 130 : 'none', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 8, pointerEvents: 'auto' }}>
          {alerts.map(a => {
            const c = ALERT_COLOR[a.alert_level];
            const isCurrent = a.id === activeAlert?.id;
            return (
              <button key={a.id}
                onClick={() => setActiveAlert(a)}
                style={{ background: isCurrent ? `${c}22` : 'rgba(5,8,15,0.82)', backdropFilter: 'blur(12px)',
                  border: `1px solid ${isCurrent ? c : c + '44'}`, borderRadius: 12, padding: '10px 14px',
                  color: '#fff', textAlign: 'left', cursor: 'pointer', transition: 'all .2s' }}>
                <p style={{ margin: '0 0 2px', fontSize: 10, color: c, fontWeight: 700, textTransform: 'uppercase' }}>
                  {a.alert_level} • {a.status}
                </p>
                <p style={{ margin: 0, fontSize: 13, fontWeight: 700 }}>{a.locations?.location_name ?? 'Unknown'}</p>
              </button>
            );
          })}
        </div>
      )}

      {/* Bottom controls */}
      <div style={{ position: 'absolute', bottom: isMobile ? 14 : 32, left: '50%', transform: 'translateX(-50%)', zIndex: 20, display: 'flex', gap: isMobile ? 6 : 14, pointerEvents: 'auto', width: isMobile ? '95vw' : 'auto', justifyContent: 'center' }}>
        <button onClick={handleRecenter} style={{
          display: 'flex', alignItems: 'center', gap: 8,
          background: 'rgba(0,0,0,0.8)', border: '2px solid #00d4ff', color: '#00d4ff',
          padding: isMobile ? '10px 12px' : '12px 22px', borderRadius: 9999, fontWeight: 700, fontSize: isMobile ? 11 : 14,
          cursor: 'pointer', letterSpacing: '.06em', transition: 'background .2s',
          flex: isMobile ? 1 : 'initial', justifyContent: 'center',
        }}
          onMouseEnter={e => (e.currentTarget.style.background = 'rgba(0,100,120,0.5)')}
          onMouseLeave={e => (e.currentTarget.style.background = 'rgba(0,0,0,0.8)')}>
          <Target size={18} /> RECENTER
        </button>

        <button onClick={handleResetNorth} style={{
          display: 'flex', alignItems: 'center', gap: 8,
          background: 'rgba(0,0,0,0.8)', border: '2px solid #a78bfa', color: '#a78bfa',
          padding: isMobile ? '10px 12px' : '12px 22px', borderRadius: 9999, fontWeight: 700, fontSize: isMobile ? 11 : 14,
          cursor: 'pointer', letterSpacing: '.06em', transition: 'background .2s',
          flex: isMobile ? 1 : 'initial', justifyContent: 'center',
        }}
          onMouseEnter={e => (e.currentTarget.style.background = 'rgba(60,0,120,0.5)')}
          onMouseLeave={e => (e.currentTarget.style.background = 'rgba(0,0,0,0.8)')}>
          <RotateCcw size={18} /> RESET NORTH
        </button>

        <button onClick={handleToggle3D} style={{
          display: 'flex', alignItems: 'center', gap: 8,
          background: is3D ? 'rgba(0,212,255,0.15)' : 'rgba(0,0,0,0.8)',
          border: `2px solid ${is3D ? '#00d4ff' : '#4ade80'}`,
          color: is3D ? '#00d4ff' : '#4ade80',
          padding: isMobile ? '10px 12px' : '12px 22px', borderRadius: 9999, fontWeight: 700, fontSize: isMobile ? 11 : 14,
          cursor: 'pointer', letterSpacing: '.06em', transition: 'all .2s',
          flex: isMobile ? 1 : 'initial', justifyContent: 'center',
        }}
          onMouseEnter={e => (e.currentTarget.style.background = is3D ? 'rgba(0,100,120,0.5)' : 'rgba(0,100,60,0.4)')}
          onMouseLeave={e => (e.currentTarget.style.background = is3D ? 'rgba(0,212,255,0.15)' : 'rgba(0,0,0,0.8)')}>
          <Layers size={18} /> {is3D ? '3D ON' : '2D MAP'}
        </button>
      </div>

      {/* ── Compass Rose + Pitch indicator ─────────────────────── */}
      <div style={{
        position: 'absolute', bottom: isMobile ? 74 : 110, right: isMobile ? 10 : 20, zIndex: 20,
        display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6,
        pointerEvents: 'auto',
        transform: isMobile ? 'scale(0.9)' : 'none',
        transformOrigin: 'bottom right',
      }}>
        {/* Compass ring */}
        <div style={{
          width: 72, height: 72,
          borderRadius: '50%',
          background: 'rgba(5,8,15,0.88)',
          backdropFilter: 'blur(14px)',
          border: '1.5px solid rgba(167,139,250,0.4)',
          boxShadow: '0 0 18px rgba(167,139,250,0.15)',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          position: 'relative',
          cursor: 'pointer',
        }} onClick={handleResetNorth} title="Click to reset north">
          {/* Cardinal labels */}
          {[['N',0],['E',90],['S',180],['W',270]].map(([lbl, deg]) => {
            const rad = ((Number(deg) - bearing) * Math.PI) / 180;
            const r = 26;
            const x = 36 + r * Math.sin(rad);
            const y = 36 - r * Math.cos(rad);
            return (
              <span key={lbl} style={{
                position: 'absolute',
                left: x, top: y,
                transform: 'translate(-50%,-50%)',
                fontSize: lbl === 'N' ? 10 : 8,
                fontWeight: lbl === 'N' ? 900 : 600,
                color: lbl === 'N' ? '#ff4444' : '#a78bfa',
                textShadow: lbl === 'N' ? '0 0 8px #ff4444' : 'none',
                pointerEvents: 'none',
              }}>{lbl}</span>
            );
          })}
          {/* Needle */}
          <div style={{
            position: 'absolute',
            width: 3, height: 28,
            bottom: '50%',
            left: '50%',
            transformOrigin: 'bottom center',
            transform: `translateX(-50%) rotate(${-bearing}deg)`,
            borderRadius: '2px 2px 0 0',
            background: 'linear-gradient(to top, #a78bfa, #ff4444)',
            boxShadow: '0 0 6px #ff444488',
          }} />
          <div style={{
            position: 'absolute',
            width: 3, height: 14,
            top: '50%',
            left: '50%',
            transformOrigin: 'top center',
            transform: `translateX(-50%) rotate(${-bearing}deg)`,
            background: '#a78bfa88',
            borderRadius: '0 0 2px 2px',
          }} />
          {/* Center dot */}
          <div style={{
            width: 6, height: 6, borderRadius: '50%',
            background: '#fff',
            boxShadow: '0 0 4px #fff',
            position: 'absolute', zIndex: 2,
          }} />
        </div>
        {/* Bearing readout */}
        <div style={{
          background: 'rgba(5,8,15,0.88)',
          backdropFilter: 'blur(10px)',
          border: '1px solid rgba(167,139,250,0.3)',
          borderRadius: 8,
          padding: '3px 10px',
          fontSize: 11,
          fontWeight: 700,
          color: '#a78bfa',
          letterSpacing: '.1em',
          display: 'flex', alignItems: 'center', gap: 5,
        }}>
          <Navigation size={10} /> {((bearing % 360) + 360) % 360}°
        </div>
        {/* Pitch indicator */}
        <div style={{
          background: 'rgba(5,8,15,0.88)',
          backdropFilter: 'blur(10px)',
          border: '1px solid rgba(0,212,255,0.3)',
          borderRadius: 8,
          padding: '3px 10px',
          fontSize: 11,
          fontWeight: 700,
          color: '#00d4ff',
          letterSpacing: '.08em',
          display: 'flex', alignItems: 'center', gap: 5,
          cursor: 'pointer',
        }} onClick={handleToggle3D} title="Toggle 3D">
          <Layers size={10} /> {pitch}° TILT
        </div>
        <div style={{ fontSize: 9, color: '#556', fontWeight: 600, letterSpacing: '.06em' }}>DRAG TO ROTATE</div>
      </div>

      {/* Legend */}
      <div style={{ position: 'absolute', bottom: isMobile ? 78 : 32, left: isMobile ? 10 : 20, zIndex: 20, display: isMobile ? 'none' : 'flex', flexDirection: 'column', gap: 6, pointerEvents: 'none' }}>
        {[['#00d4ff', 'Route to fire'], ['#ff2244', 'Active fire'], ['#ffaa00', 'Medium alert']].map(([c, label]) => (
          <div key={label} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, fontWeight: 600, color: '#ccd' }}>
            <div style={{ width: 28, height: 3, background: c, borderRadius: 2, boxShadow: `0 0 6px ${c}` }} />
            {label}
          </div>
        ))}
      </div>

      <style>{`
        /* ── Dot-pulse truck marker (blue) ─────────────────── */
        .dot-pulse-wrapper {
          position: relative;
          width: 56px;
          height: 56px;
          display: flex;
          align-items: center;
          justify-content: center;
        }
        .dot-core {
          position: absolute;
          width: 16px;
          height: 16px;
          border-radius: 50%;
          background: #3b82f6;
          box-shadow: 0 0 10px #3b82f6, 0 0 22px #3b82f688, 0 0 36px #3b82f644;
          z-index: 4;
        }
        .dot-ring {
          position: absolute;
          border-radius: 50%;
          border: 1.5px solid #3b82f6;
          animation: dot-expand linear infinite;
          opacity: 0;
        }
        .dot-ring-1 { width: 26px; height: 26px; animation-duration: 1.8s; animation-delay: 0s; }
        .dot-ring-2 { width: 40px; height: 40px; animation-duration: 1.8s; animation-delay: 0.6s; }
        .dot-ring-3 { width: 56px; height: 56px; animation-duration: 1.8s; animation-delay: 1.2s; }
        @keyframes dot-expand {
          0%   { transform: scale(0.3); opacity: 0.85; }
          100% { transform: scale(1);   opacity: 0; }
        }
        .dot-label {
          position: absolute;
          bottom: -18px;
          left: 50%;
          transform: translateX(-50%);
          font-size: 9px;
          font-weight: 800;
          letter-spacing: .12em;
          color: #3b82f6;
          text-shadow: 0 0 6px #3b82f6;
          white-space: nowrap;
          z-index: 5;
        }

        /* ── Fire marker animations ────────────────────────── */
        @keyframes fire-circle-pulse {
          0%,100% { box-shadow: 0 0 12px currentColor, 0 0 28px currentColor88; }
          50%     { box-shadow: 0 0 20px currentColor, 0 0 48px currentColor88; }
        }
        @keyframes fire-halo {
          0%   { opacity: 0.8; transform: scale(1); }
          70%  { opacity: 0;   transform: scale(2); }
          100% { opacity: 0;   transform: scale(2); }
        }
        /* ── Alert blink ───────────────────────────────────── */
        @keyframes blink {
          0%,100%{opacity:1} 50%{opacity:.3}
        }
        @keyframes corner-alert-glow {
          0%, 100% {
            box-shadow: 0 0 12px rgba(255,34,68,0.35), 0 0 24px rgba(255,34,68,0.28), 0 0 40px rgba(255,34,68,0.16);
          }
          50% {
            box-shadow: 0 0 20px rgba(255,34,68,0.55), 0 0 40px rgba(255,34,68,0.45), 0 0 64px rgba(255,34,68,0.3);
          }
        }
        /* ── Arrived toast animation ───────────────────────── */
        @keyframes arrived-in {
          0%   { opacity:0; transform:translateX(-50%) translateY(20px) scale(.9); }
          100% { opacity:1; transform:translateX(-50%) translateY(0)    scale(1); }
        }
        @keyframes arrived-out {
          0%   { opacity:1; }
          100% { opacity:0; transform:translateX(-50%) translateY(-12px); }
        }
        .maplibregl-popup-content { background:transparent!important; padding:0!important; box-shadow:none!important; }
        .maplibregl-popup-tip { display:none!important; }
        .maplibregl-canvas { outline:none; }
        ::-webkit-scrollbar { width:4px; }
        ::-webkit-scrollbar-track { background:transparent; }
        ::-webkit-scrollbar-thumb { background:#334; border-radius:4px; }
      `}</style>
    </div>
  );
};

export default App;