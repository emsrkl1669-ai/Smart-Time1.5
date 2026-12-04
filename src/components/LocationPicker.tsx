import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { WorkLocation } from '../types';
import { calculateDistanceMeters } from '../services/api';
import {
  MapPin,
  RefreshCw,
  ExternalLink,
  AlertTriangle,
  Building2,
  Radar,
  ShieldCheck,
  Navigation,
} from 'lucide-react';

export interface LocationData {
  latitude: number;
  longitude: number;
  accuracy?: number;
  locationName: string;
  selectedWorkLocationId?: string;
  selectedWorkLocationName?: string;
  isWithinGeofence?: boolean;
  distanceMeters?: number;
  deviceLatitude?: number;
  deviceLongitude?: number;
  detailedAddress?: string;
  gpsUnavailable?: boolean;
}

interface LocationPickerProps {
  location: LocationData | null;
  workLocations?: WorkLocation[];
  userAssignedLocationId?: string;
  userAssignedLocationName?: string;
  onLocationUpdate: (loc: LocationData) => void;
  isLoading: boolean;
  setIsLoading: (loading: boolean) => void;
}

function formatThaiNominatimAddress(address: any, displayName?: string): string {
  if (!address || typeof address !== 'object') {
    return displayName || '';
  }

  const parts: string[] = [];
  const houseRoad = [
    address.house_number ? `เลขที่ ${address.house_number}` : '',
    address.road || address.pedestrian || address.footway || '',
  ]
    .filter(Boolean)
    .join(' ');
  if (houseRoad) parts.push(houseRoad);

  const subdistrict =
    address.suburb || address.quarter || address.village || address.neighbourhood || address.hamlet;
  if (subdistrict) {
    parts.push(
      subdistrict.startsWith('ต.') || subdistrict.startsWith('ตำบล') || subdistrict.startsWith('แขวง')
        ? subdistrict
        : `ต.${subdistrict}`
    );
  }

  const district = address.city_district || address.county || address.town || address.city;
  if (district && district !== subdistrict) {
    parts.push(
      district.startsWith('อ.') || district.startsWith('อำเภอ') || district.startsWith('เขต')
        ? district
        : `อ.${district}`
    );
  }

  const province = address.state || address.province;
  if (province && province !== district) {
    parts.push(
      province.startsWith('จ.') || province.startsWith('จังหวัด') || province.includes('กรุงเทพ')
        ? province
        : `จ.${province}`
    );
  }

  if (address.postcode) {
    parts.push(address.postcode);
  }

  const combined = parts.filter(Boolean).join(' ');
  return combined || displayName || '';
}

export const MANDATORY_CHECKIN_LOCATION: WorkLocation = {
  id: 'loc_bualuang_hq',
  name: 'มูลนิธิร่วมกุศล สมุทรปราการ (ศูนย์วิทยุบัวหลวง กู้ชีพกู้ภัย)',
  code: 'LOC-BUALUANG-HQ',
  address:
    '57/1 ซอยท้ายบ้าน 17, ตำบลปากน้ำ, เทศบาลนครสมุทรปราการ, อำเภอเมืองสมุทรปราการ, จังหวัดสมุทรปราการ 10290',
  latitude: 13.5781067,
  longitude: 100.594069,
  radiusMeters: 200,
  departmentId: 'all',
  departmentName: 'ทุกแผนก (ใช้ร่วมกัน)',
  isActive: true,
  createdAt: '2026-01-01T08:00:00.000Z',
};

function getActiveLocations(workLocations: WorkLocation[]): WorkLocation[] {
  const active = workLocations.filter((w) => w && w.isActive !== false && Number.isFinite(Number(w.latitude)) && Number.isFinite(Number(w.longitude)));
  if (active.length === 0) {
    return [MANDATORY_CHECKIN_LOCATION];
  }
  return active.map((loc) => ({
    ...loc,
    latitude: Number(loc.latitude),
    longitude: Number(loc.longitude),
    radiusMeters: Number(loc.radiusMeters) > 0 ? Number(loc.radiusMeters) : 200,
  }));
}

export const LocationPicker: React.FC<LocationPickerProps> = ({
  location,
  workLocations = [],
  userAssignedLocationId,
  onLocationUpdate,
  isLoading,
  setIsLoading,
}) => {
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [deviceCoords, setDeviceCoords] = useState<{
    latitude: number;
    longitude: number;
    accuracy?: number;
  } | null>(null);
  const [selectedLocId, setSelectedLocId] = useState<string>('');
  const [manualOverrideId, setManualOverrideId] = useState<boolean>(false);
  const [resolvedAddress, setResolvedAddress] = useState<string>('');
  const lastGeocodedKeyRef = useRef<string>('');
  const watchIdRef = useRef<number | null>(null);
  const watchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const activeLocations = useMemo(() => getActiveLocations(workLocations), [workLocations]);

  // Resolve active checkpoint: manual pick -> assigned -> nearest to device -> HQ/first
  const selectedLocationObj = useMemo(() => {
    if (manualOverrideId && selectedLocId) {
      const manual = activeLocations.find((w) => w.id === selectedLocId);
      if (manual) return manual;
    }
    if (userAssignedLocationId) {
      const assigned = activeLocations.find((w) => w.id === userAssignedLocationId);
      if (assigned) return assigned;
    }
    if (deviceCoords && activeLocations.length > 1) {
      let nearest = activeLocations[0];
      let minDist = Infinity;
      for (const loc of activeLocations) {
        const d = calculateDistanceMeters(
          deviceCoords.latitude,
          deviceCoords.longitude,
          loc.latitude,
          loc.longitude
        );
        if (d < minDist) {
          minDist = d;
          nearest = loc;
        }
      }
      return nearest;
    }
    return (
      activeLocations.find(
        (w) => w.id === MANDATORY_CHECKIN_LOCATION.id || w.code === MANDATORY_CHECKIN_LOCATION.code
      ) || activeLocations[0]
    );
  }, [activeLocations, deviceCoords, manualOverrideId, selectedLocId, userAssignedLocationId]);

  // Reverse geocode real device coordinates in Thai
  const reverseGeocodeThai = useCallback(
    async (lat: number, lon: number, fallbackAddr?: string): Promise<string> => {
      const cacheKey = `${lat.toFixed(4)},${lon.toFixed(4)}`;
      if (lastGeocodedKeyRef.current === cacheKey && resolvedAddress) {
        return resolvedAddress;
      }
      try {
        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timeoutId = controller ? setTimeout(() => controller.abort(), 3500) : null;
        const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${encodeURIComponent(
          lat
        )}&lon=${encodeURIComponent(lon)}&accept-language=th&addressdetails=1`;
        const res = await fetch(url, controller ? { signal: controller.signal } : undefined);
        if (timeoutId) clearTimeout(timeoutId);
        if (res.ok) {
          const json = await res.json();
          const formatted = formatThaiNominatimAddress(json.address, json.display_name);
          if (formatted) {
            lastGeocodedKeyRef.current = cacheKey;
            setResolvedAddress(formatted);
            return formatted;
          }
        }
      } catch {
        // Fallback cleanly if offline or geocoder unavailable
      }
      return fallbackAddr || '';
    },
    [resolvedAddress]
  );

  // Emit real device coordinates + accurate distance against targetLoc
  const emitLocationState = useCallback(
    (
      currentDevice: { latitude: number; longitude: number; accuracy?: number } | null,
      targetLoc: WorkLocation,
      overrideDetailedAddress?: string
    ) => {
      if (currentDevice) {
        const distanceMeters = Math.round(
          calculateDistanceMeters(
            currentDevice.latitude,
            currentDevice.longitude,
            targetLoc.latitude,
            targetLoc.longitude
          )
        );
        const radius = Number(targetLoc.radiusMeters) > 0 ? Number(targetLoc.radiusMeters) : 200;
        const isWithinGeofence = distanceMeters <= radius;
        const bestAddress =
          overrideDetailedAddress || resolvedAddress || targetLoc.address || targetLoc.name;

        onLocationUpdate({
          latitude: currentDevice.latitude,
          longitude: currentDevice.longitude,
          accuracy: currentDevice.accuracy,
          locationName: `${targetLoc.name}${targetLoc.address ? ` • ${targetLoc.address}` : ''}`,
          selectedWorkLocationId: targetLoc.id,
          selectedWorkLocationName: targetLoc.name,
          isWithinGeofence,
          distanceMeters,
          deviceLatitude: currentDevice.latitude,
          deviceLongitude: currentDevice.longitude,
          detailedAddress: bestAddress,
          gpsUnavailable: false,
        });
      } else {
        onLocationUpdate({
          latitude: targetLoc.latitude,
          longitude: targetLoc.longitude,
          accuracy: undefined,
          locationName: `${targetLoc.name}${targetLoc.address ? ` • ${targetLoc.address}` : ''}`,
          selectedWorkLocationId: targetLoc.id,
          selectedWorkLocationName: targetLoc.name,
          isWithinGeofence: false,
          distanceMeters: undefined,
          deviceLatitude: undefined,
          deviceLongitude: undefined,
          detailedAddress: targetLoc.address || targetLoc.name,
          gpsUnavailable: true,
        });
      }
    },
    [onLocationUpdate, resolvedAddress]
  );

  const clearGpsWatch = () => {
    if (watchIdRef.current !== null && typeof navigator !== 'undefined' && navigator.geolocation) {
      navigator.geolocation.clearWatch(watchIdRef.current);
      watchIdRef.current = null;
    }
    if (watchTimerRef.current) {
      clearTimeout(watchTimerRef.current);
      watchTimerRef.current = null;
    }
  };

  const fetchDeviceGPS = () => {
    clearGpsWatch();
    setIsLoading(true);
    setErrorMsg(null);

    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      setErrorMsg('อุปกรณ์นี้ไม่รองรับ GPS กรุณาใช้อุปกรณ์ที่เปิดใช้งานตำแหน่ง');
      setDeviceCoords(null);
      setIsLoading(false);
      emitLocationState(null, selectedLocationObj);
      return;
    }

    let bestFix: { latitude: number; longitude: number; accuracy: number } | null = null;
    let settled = false;

    const finalizeFix = async (fix: { latitude: number; longitude: number; accuracy: number }) => {
      if (settled) return;
      settled = true;
      clearGpsWatch();
      setDeviceCoords(fix);
      setErrorMsg(null);
      setIsLoading(false);

      const addr = await reverseGeocodeThai(fix.latitude, fix.longitude, selectedLocationObj.address);
      emitLocationState(fix, selectedLocationObj, addr || undefined);
    };

    const failWithMessage = (err?: GeolocationPositionError) => {
      if (settled) return;
      settled = true;
      clearGpsWatch();
      setDeviceCoords(null);
      setIsLoading(false);
      if (err && err.code === err.PERMISSION_DENIED) {
        setErrorMsg('ยังไม่ได้รับอนุญาตเข้าถึง GPS กรุณาเปิดสิทธิ์ Location ในเบราว์เซอร์แล้วกดเช็คระยะ GPS อีกครั้ง');
      } else {
        setErrorMsg('ไม่สามารถรับสัญญาณ GPS จากอุปกรณ์ได้ในขณะนี้ กรุณาลองใหม่อีกครั้ง');
      }
      emitLocationState(null, selectedLocationObj);
    };

    // Start brief high-accuracy watch to get sharpest fix (up to 3.5s, early exit if <= 25m)
    try {
      watchIdRef.current = navigator.geolocation.watchPosition(
        (pos) => {
          const acc = Math.round(pos.coords.accuracy);
          const candidate = {
            latitude: pos.coords.latitude,
            longitude: pos.coords.longitude,
            accuracy: acc,
          };
          if (!bestFix || acc < bestFix.accuracy) {
            bestFix = candidate;
            setDeviceCoords(candidate);
            emitLocationState(candidate, selectedLocationObj);
          }
          if (acc <= 25) {
            void finalizeFix(candidate);
          }
        },
        () => {
          // If watchPosition errors before any fix, fallback to standard getCurrentPosition
          if (!bestFix) {
            clearGpsWatch();
            navigator.geolocation.getCurrentPosition(
              (pos) => {
                void finalizeFix({
                  latitude: pos.coords.latitude,
                  longitude: pos.coords.longitude,
                  accuracy: Math.round(pos.coords.accuracy),
                });
              },
              (fallbackErr) => failWithMessage(fallbackErr),
              { enableHighAccuracy: false, timeout: 8000, maximumAge: 60000 }
            );
          }
        },
        { enableHighAccuracy: true, timeout: 7000, maximumAge: 10000 }
      );

      watchTimerRef.current = setTimeout(() => {
        if (bestFix) {
          void finalizeFix(bestFix);
        } else {
          // Fallback once with standard accuracy if high-accuracy took too long
          navigator.geolocation.getCurrentPosition(
            (pos) => {
              void finalizeFix({
                latitude: pos.coords.latitude,
                longitude: pos.coords.longitude,
                accuracy: Math.round(pos.coords.accuracy),
              });
            },
            (err) => failWithMessage(err),
            { enableHighAccuracy: false, timeout: 6000, maximumAge: 60000 }
          );
        }
      }, 3500);
    } catch {
      failWithMessage();
    }
  };

  // Re-emit accurate distances when target checkpoint changes
  useEffect(() => {
    emitLocationState(deviceCoords, selectedLocationObj);
  }, [selectedLocationObj.id, workLocations]);

  // Fetch device GPS on mount and cleanup watch on unmount
  useEffect(() => {
    fetchDeviceGPS();
    return () => {
      clearGpsWatch();
    };
  }, []);

  const radius = selectedLocationObj.radiusMeters || 200;
  const mapCenterLat = deviceCoords?.latitude ?? selectedLocationObj.latitude;
  const mapCenterLon = deviceCoords?.longitude ?? selectedLocationObj.longitude;

  return (
    <div className="bg-white rounded-2xl p-3 sm:p-4 border border-slate-200 shadow-xs space-y-3.5 w-full min-w-0">
      {/* Header with Title & Refresh button */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <div className="p-2 bg-indigo-50 text-indigo-600 rounded-xl shrink-0">
            <MapPin className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <span className="text-xs sm:text-sm font-bold text-slate-800 block leading-tight">
              ตำแหน่งปฏิบัติงาน & GPS จริง
            </span>
            <div className="flex items-center gap-1.5 text-[10px] text-emerald-700 mt-0.5 font-medium">
              <ShieldCheck className="w-3 h-3 text-emerald-600 shrink-0" />
              <span className="truncate">
                จุดเช็คอิน: {selectedLocationObj.name} ({selectedLocationObj.code})
              </span>
            </div>
          </div>
        </div>

        <button
          type="button"
          onClick={() => fetchDeviceGPS()}
          disabled={isLoading}
          className="text-xs text-indigo-600 hover:text-indigo-700 flex items-center gap-1 font-semibold bg-indigo-50 hover:bg-indigo-100 px-2.5 py-1.5 rounded-xl transition active:scale-95 disabled:opacity-50 cursor-pointer shrink-0"
          title="อัปเดตตำแหน่ง GPS จริงและคำนวณระยะห่างใหม่"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
          <span>{isLoading ? 'กำลังระบุตำแหน่ง...' : 'เช็คระยะ GPS'}</span>
        </button>
      </div>

      {/* Location selector when multiple active workLocations exist */}
      {activeLocations.length > 1 && (
        <div>
          <label className="block text-[11px] font-semibold text-slate-600 mb-1">
            เลือกจุดเช็คอิน ({activeLocations.length} แห่ง)
          </label>
          <select
            value={selectedLocationObj.id}
            onChange={(e) => {
              setSelectedLocId(e.target.value);
              setManualOverrideId(true);
            }}
            className="w-full text-xs px-3 py-2 rounded-xl border border-slate-200 bg-slate-50 text-slate-800 font-medium focus:outline-none focus:ring-2 focus:ring-indigo-500"
          >
            {activeLocations.map((loc) => (
              <option key={loc.id} value={loc.id}>
                {loc.name} ({loc.code}) • รัศมี {loc.radiusMeters || 200} ม.
              </option>
            ))}
          </select>
        </div>
      )}

      {errorMsg && (
        <div className="text-xs bg-amber-50 text-amber-800 p-2.5 rounded-xl border border-amber-200 flex items-start gap-1.5">
          <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
          <span>{errorMsg}</span>
        </div>
      )}

      {/* Selected Work Location Card */}
      <div className="bg-indigo-50/70 p-3 rounded-2xl border border-indigo-200/80 space-y-1.5">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <span className="text-xs font-bold text-indigo-950 flex items-center gap-1.5">
            <Building2 className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
            <span>{selectedLocationObj.name}</span>
          </span>
          <span className="text-[10px] bg-indigo-600 text-white font-mono font-bold px-2 py-0.5 rounded-full shrink-0">
            {selectedLocationObj.code}
          </span>
        </div>
        {selectedLocationObj.address && (
          <p className="text-[11px] text-slate-600 leading-relaxed">{selectedLocationObj.address}</p>
        )}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] text-slate-600 pt-0.5">
          <span className="font-mono text-indigo-800 font-semibold">
            หมุดจุดเช็คอิน: {selectedLocationObj.latitude.toFixed(6)}, {selectedLocationObj.longitude.toFixed(6)}
          </span>
          <span className="text-emerald-700 font-semibold">• รัศมีที่อนุญาต {radius} ม.</span>
        </div>
      </div>

      {/* Embedded Live Map Preview */}
      <div className="rounded-2xl overflow-hidden border border-slate-200 shadow-2xs relative bg-slate-100">
        <div className="relative w-full h-40 sm:h-52 lg:h-56">
          <iframe
            key={`map-${selectedLocationObj.id}-${mapCenterLat.toFixed(4)}-${mapCenterLon.toFixed(4)}`}
            title={`แผนที่พิกัด ${selectedLocationObj.name}`}
            width="100%"
            height="100%"
            frameBorder="0"
            scrolling="no"
            marginHeight={0}
            marginWidth={0}
            src={`https://www.openstreetmap.org/export/embed.html?bbox=${mapCenterLon - 0.004}%2C${mapCenterLat - 0.0025}%2C${mapCenterLon + 0.004}%2C${mapCenterLat + 0.0025}&layer=mapnik&marker=${mapCenterLat}%2C${mapCenterLon}`}
            className="w-full h-full"
          />
          <div className="absolute top-2 left-2 right-2 flex items-center justify-between gap-1 pointer-events-none">
            <span className="text-[10px] bg-slate-900/85 backdrop-blur-md text-white font-semibold px-2 py-1 rounded-lg shadow-sm flex items-center gap-1 truncate max-w-[70%]">
              <Navigation className="w-3 h-3 text-emerald-400 shrink-0" />
              <span className="truncate">
                {deviceCoords ? 'พิกัด GPS ปัจจุบันของคุณ' : `หมุด: ${selectedLocationObj.name}`}
              </span>
            </span>
            <span className="text-[10px] bg-emerald-600/90 text-white font-mono px-2 py-1 rounded-lg shadow-sm shrink-0">
              รัศมี {radius} ม.
            </span>
          </div>
        </div>
      </div>

      {/* Distance & GPS Verification Box */}
      {location ? (
        <div className="space-y-2">
          <div
            className={`p-2.5 rounded-xl text-xs flex flex-wrap sm:flex-nowrap items-center justify-between gap-2 border ${
              location.gpsUnavailable
                ? 'bg-rose-50 border-rose-200 text-rose-900'
                : location.isWithinGeofence
                ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                : 'bg-amber-50 border-amber-200 text-amber-900'
            }`}
          >
            <div className="flex items-center gap-2 min-w-0">
              <Radar
                className={`w-4 h-4 shrink-0 ${
                  location.gpsUnavailable
                    ? 'text-rose-600'
                    : location.isWithinGeofence
                    ? 'text-emerald-600'
                    : 'text-amber-600'
                }`}
              />
              <div className="truncate">
                <span className="font-bold">{selectedLocationObj.name}</span>
                <span className="text-[10px] text-slate-500 block truncate">
                  {location.gpsUnavailable
                    ? 'ไม่พบสัญญาณ GPS จากอุปกรณ์'
                    : `ความแม่นยำ GPS ±${location.accuracy ?? '-'} ม.`}
                </span>
              </div>
            </div>

            <div className="font-mono text-[11px] shrink-0 font-semibold text-right">
              {location.gpsUnavailable ? (
                <span className="text-rose-700 bg-rose-100 px-2 py-0.5 rounded-md">
                  ⚠️ ไม่พบ GPS อุปกรณ์
                </span>
              ) : location.distanceMeters !== undefined ? (
                location.isWithinGeofence ? (
                  <span className="text-emerald-700 bg-emerald-100/70 px-2 py-0.5 rounded-md">
                    ✓ ในรัศมี ({location.distanceMeters} ม.)
                  </span>
                ) : (
                  <span className="text-amber-700 bg-amber-100/70 px-2 py-0.5 rounded-md">
                    ⚠️ นอกรัศมี {location.distanceMeters} ม.
                  </span>
                )
              ) : (
                <span className="text-slate-600">กำลังวัดระยะ...</span>
              )}
            </div>
          </div>

          <div className="bg-slate-50 p-3 rounded-xl border border-slate-200">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="text-xs font-bold text-slate-800 line-clamp-1">
                  {deviceCoords ? '📡 พิกัด GPS ของอุปกรณ์คุณ' : `📍 หมุดอ้างอิง: ${selectedLocationObj.name}`}
                </p>
                {location.detailedAddress && (
                  <p className="text-[11px] text-slate-500 line-clamp-1 mt-0.5">{location.detailedAddress}</p>
                )}
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mt-1 text-[11px] text-slate-600 font-mono">
                  <span className="font-semibold text-indigo-700">Lat: {location.latitude.toFixed(5)}</span>
                  <span className="font-semibold text-indigo-700">Lon: {location.longitude.toFixed(5)}</span>
                  {location.accuracy !== undefined && (
                    <span className="text-slate-500 font-sans">±{location.accuracy} ม.</span>
                  )}
                </div>
              </div>

              <a
                href={`https://www.google.com/maps?q=${location.latitude},${location.longitude}`}
                target="_blank"
                rel="noreferrer"
                className="text-[11px] text-indigo-600 hover:text-indigo-700 font-semibold flex items-center gap-1 shrink-0 bg-white px-2.5 py-1.5 rounded-lg border border-slate-200 hover:bg-slate-50 transition shadow-2xs"
              >
                <span>Google Maps</span>
                <ExternalLink className="w-3 h-3" />
              </a>
            </div>
          </div>
        </div>
      ) : (
        <div className="bg-slate-50 p-4 rounded-xl border border-slate-200 text-center">
          <p className="text-xs text-slate-500">กำลังระบุตำแหน่ง GPS จากอุปกรณ์...</p>
        </div>
      )}
    </div>
  );
};
