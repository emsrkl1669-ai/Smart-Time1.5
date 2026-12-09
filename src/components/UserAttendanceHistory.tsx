import React, { useMemo, useState } from 'react';
import { AttendanceRecord, getRoleLabelThai } from '../types';
import {
  Clock,
  MapPin,
  Calendar,
  ExternalLink,
  X,
  Image as ImageIcon,
  WifiOff,
  Download,
  Search,
  QrCode,
  ClipboardList,
} from 'lucide-react';
import { triggerBrowserDownload } from '../utils/export';

interface UserAttendanceHistoryProps {
  records: AttendanceRecord[];
  allRecords?: AttendanceRecord[];
  canViewAll?: boolean;
  onOpenFullTable?: () => void;
}

export const UserAttendanceHistory: React.FC<UserAttendanceHistoryProps> = ({
  records,
  allRecords,
  canViewAll = false,
  onOpenFullTable,
}) => {
  const [scope, setScope] = useState<'all' | 'mine'>(canViewAll ? 'all' : 'mine');
  const [typeFilter, setTypeFilter] = useState<'all' | 'check_in' | 'check_out'>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedPhotoRecord, setSelectedPhotoRecord] = useState<AttendanceRecord | null>(null);
  const [selectedLocation, setSelectedLocation] = useState<{
    lat: number;
    lng: number;
    name: string;
  } | null>(null);

  const sourceRecords = useMemo(() => {
    const base = canViewAll && scope === 'all' && Array.isArray(allRecords) ? allRecords : records;
    const getMs = (r: AttendanceRecord) =>
      new Date(r.timestamp || `${r.date}T${r.time || '00:00:00'}+07:00`).getTime() || 0;
    return [...base].sort((a, b) => getMs(b) - getMs(a));
  }, [records, allRecords, canViewAll, scope]);

  const checkInCount = useMemo(
    () => sourceRecords.filter((r) => r.type === 'check_in').length,
    [sourceRecords]
  );
  const checkOutCount = useMemo(
    () => sourceRecords.filter((r) => r.type === 'check_out').length,
    [sourceRecords]
  );

  const filteredRecords = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return sourceRecords.filter((r) => {
      if (typeFilter !== 'all' && r.type !== typeFilter) return false;
      if (q) {
        const hit =
          (r.userName || '').toLowerCase().includes(q) ||
          (r.departmentName || '').toLowerCase().includes(q) ||
          (r.locationName || '').toLowerCase().includes(q) ||
          (r.address || '').toLowerCase().includes(q) ||
          (r.date || '').toLowerCase().includes(q) ||
          (r.qrVerificationCode || '').toLowerCase().includes(q) ||
          (r.note || '').toLowerCase().includes(q);
        if (!hit) return false;
      }
      return true;
    });
  }, [sourceRecords, typeFilter, searchQuery]);

  const handleDownloadPhoto = (rec: AttendanceRecord) => {
    if (!rec.photo) return;
    const safeName = (rec.userName || 'photo').replace(/[^a-zA-Z0-9ก-๙_-]/g, '_');
    triggerBrowserDownload(
      rec.photo,
      `SmartTime-${safeName}-${rec.date || 'capture'}-${(rec.time || '').replace(/:/g, '')}.jpg`
    );
  };

  return (
    <div className="bg-white rounded-3xl border border-slate-200/90 p-3.5 sm:p-6 shadow-xs w-full min-w-0 space-y-4">
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div>
          <h3 className="text-base sm:text-lg font-bold text-slate-800 flex items-center gap-2">
            <Clock className="w-5 h-5 text-indigo-600 shrink-0" />
            <span>
              {canViewAll && scope === 'all'
                ? 'รายการลงเวลาเข้า-ออกทั้งหมดทุกคน'
                : 'ประวัติการลงเวลาเข้า-ออกทั้งหมดของฉัน'}
            </span>
          </h3>
          <p className="text-xs text-slate-500 mt-0.5">
            แสดงทั้งหมด {filteredRecords.length} จาก {sourceRecords.length} รายการ (เข้างาน {checkInCount} • ออกงาน {checkOutCount} ครั้ง)
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {canViewAll && Array.isArray(allRecords) && (
            <div className="inline-flex items-center gap-1 bg-slate-100 p-1 rounded-xl text-xs font-semibold">
              <button
                type="button"
                onClick={() => setScope('all')}
                className={`px-2.5 py-1 rounded-lg transition cursor-pointer ${
                  scope === 'all' ? 'bg-white text-indigo-700 shadow-2xs' : 'text-slate-600'
                }`}
              >
                ทั้งหมดทุกคน ({allRecords.length})
              </button>
              <button
                type="button"
                onClick={() => setScope('mine')}
                className={`px-2.5 py-1 rounded-lg transition cursor-pointer ${
                  scope === 'mine' ? 'bg-white text-indigo-700 shadow-2xs' : 'text-slate-600'
                }`}
              >
                ของฉัน ({records.length})
              </button>
            </div>
          )}

          {onOpenFullTable && (
            <button
              type="button"
              onClick={onOpenFullTable}
              className="px-3 py-1.5 rounded-xl bg-indigo-50 hover:bg-indigo-100 text-indigo-700 text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
            >
              <ClipboardList className="w-3.5 h-3.5" />
              <span>เปิดตารางจัดการทั้งหมด</span>
            </button>
          )}
        </div>
      </div>

      {/* Filters & Search */}
      {sourceRecords.length > 0 && (
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
          <div className="inline-flex items-center gap-1 bg-slate-100 p-1 rounded-xl text-xs font-semibold self-start">
            <button
              type="button"
              onClick={() => setTypeFilter('all')}
              className={`px-2.5 py-1 rounded-lg transition cursor-pointer ${
                typeFilter === 'all' ? 'bg-white text-slate-900 shadow-2xs' : 'text-slate-600'
              }`}
            >
              ทั้งหมด ({sourceRecords.length})
            </button>
            <button
              type="button"
              onClick={() => setTypeFilter('check_in')}
              className={`px-2.5 py-1 rounded-lg transition cursor-pointer ${
                typeFilter === 'check_in' ? 'bg-white text-emerald-700 shadow-2xs' : 'text-slate-600'
              }`}
            >
              🟢 เข้างาน ({checkInCount})
            </button>
            <button
              type="button"
              onClick={() => setTypeFilter('check_out')}
              className={`px-2.5 py-1 rounded-lg transition cursor-pointer ${
                typeFilter === 'check_out' ? 'bg-white text-rose-700 shadow-2xs' : 'text-slate-600'
              }`}
            >
              🔴 ออกงาน ({checkOutCount})
            </button>
          </div>

          <div className="relative sm:w-64">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="ค้นหาชื่อ, วันที่, สถานที่..."
              className="w-full pl-8 pr-3 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-500"
            />
          </div>
        </div>
      )}

      {sourceRecords.length === 0 ? (
        <div className="text-center py-12 text-slate-400 bg-slate-50/60 rounded-2xl border border-dashed border-slate-200">
          <Calendar className="w-8 h-8 text-slate-300 mx-auto mb-2" />
          <p className="text-xs sm:text-sm font-medium text-slate-500">ยังไม่มีประวัติการลงเวลาในระบบ</p>
          <p className="text-xs text-slate-400 mt-1">กดลงเวลาเข้างานหรือออกงานด้านบนเพื่อเริ่มต้น</p>
        </div>
      ) : filteredRecords.length === 0 ? (
        <div className="text-center py-10 text-slate-400 bg-slate-50/60 rounded-2xl border border-dashed border-slate-200 text-xs">
          ไม่พบรายการลงเวลาเข้า-ออกตามเงื่อนไขที่ค้นหา
        </div>
      ) : (
        <div className="space-y-3">
          {filteredRecords.map((rec) => {
            const isCheckIn = rec.type === 'check_in';
            return (
              <div
                key={rec.id}
                className="p-3.5 sm:p-4 rounded-2xl border border-slate-100 hover:border-slate-200 bg-slate-50/40 hover:bg-white transition flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-2xs"
              >
                <div className="flex items-start sm:items-center gap-3 min-w-0">
                  {/* Photo Thumbnail */}
                  {rec.photo ? (
                    <button
                      type="button"
                      onClick={() => setSelectedPhotoRecord(rec)}
                      className="relative w-12 h-16 rounded-xl overflow-hidden shrink-0 border border-slate-200 group cursor-pointer shadow-xs bg-slate-900"
                      title="ดูรูปภาพคมชัดและดาวน์โหลด"
                    >
                      <img src={rec.photo} alt={rec.userName} className="w-full h-full object-cover group-hover:scale-105 transition" />
                      <div className="absolute inset-0 bg-black/15 group-hover:bg-transparent transition" />
                    </button>
                  ) : (
                    <div className="w-12 h-16 rounded-xl bg-slate-200 flex items-center justify-center shrink-0 text-slate-400">
                      <ImageIcon className="w-5 h-5" />
                    </div>
                  )}

                  {/* Details */}
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span
                        className={`text-xs px-2.5 py-0.5 rounded-full font-bold inline-flex items-center gap-1 ${
                          isCheckIn
                            ? 'bg-emerald-100 text-emerald-800'
                            : 'bg-rose-100 text-rose-800'
                        }`}
                      >
                        {isCheckIn ? '🟢 เข้างาน' : '🔴 ออกงาน'}
                      </span>

                      <span className="text-xs font-bold text-slate-900 truncate">
                        {rec.userName}
                      </span>

                      <span className="text-[10px] text-slate-500 bg-slate-100 px-2 py-0.5 rounded-md">
                        {getRoleLabelThai(rec.userRole)} • {rec.departmentName}
                      </span>

                      <span className="text-xs font-semibold text-slate-800 font-mono">
                        {rec.date} • {rec.time} น.
                      </span>

                      {rec.isOfflineRecord && (
                        <span className="text-[10px] bg-amber-100 text-amber-800 px-2 py-0.5 rounded-md flex items-center gap-0.5">
                          <WifiOff className="w-2.5 h-2.5" /> ซิงค์ออฟไลน์
                        </span>
                      )}
                    </div>

                    <p className="text-xs text-slate-600 mt-1 flex items-center gap-1 line-clamp-1">
                      <MapPin className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                      <span>{rec.address || rec.locationName}</span>
                    </p>

                    <div className="flex flex-wrap items-center gap-2 mt-1">
                      {rec.qrVerificationCode && (
                        <span className="text-[10px] font-mono bg-indigo-50 text-indigo-700 border border-indigo-200 px-2 py-0.5 rounded inline-flex items-center gap-1">
                          <QrCode className="w-2.5 h-2.5" />
                          {rec.qrVerificationCode}
                        </span>
                      )}
                      {rec.note && (
                        <span className="text-[11px] text-slate-500 bg-white/80 px-2 py-0.5 rounded border border-slate-200/60">
                          📝 {rec.note}
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                {/* Actions */}
                <div className="flex items-center gap-2 self-end sm:self-center shrink-0">
                  <button
                    type="button"
                    onClick={() =>
                      setSelectedLocation({
                        lat: rec.latitude,
                        lng: rec.longitude,
                        name: rec.address || rec.locationName,
                      })
                    }
                    className="text-xs px-2.5 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 flex items-center gap-1 transition cursor-pointer"
                  >
                    <MapPin className="w-3.5 h-3.5 text-sky-600" />
                    <span>แผนที่</span>
                  </button>

                  <a
                    href={`https://www.google.com/maps?q=${rec.latitude},${rec.longitude}`}
                    target="_blank"
                    rel="noreferrer"
                    className="text-xs p-1.5 rounded-xl text-slate-400 hover:text-sky-600 hover:bg-sky-50 transition"
                    title="เปิดใน Google Maps"
                  >
                    <ExternalLink className="w-4 h-4" />
                  </a>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Full Wide Crisp Photo Modal */}
      {selectedPhotoRecord && (
        <div
          className="fixed inset-0 z-50 bg-black/85 backdrop-blur-xs flex items-center justify-center p-3 sm:p-6"
          onClick={() => setSelectedPhotoRecord(null)}
        >
          <div
            className="bg-white rounded-3xl max-w-4xl w-full overflow-hidden shadow-2xl relative flex flex-col max-h-[92vh]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="p-4 sm:px-6 flex items-center justify-between border-b border-slate-100 bg-slate-50">
              <div>
                <h4 className="text-sm font-bold text-slate-800">
                  รูปถ่ายยืนยันตัวตน ({selectedPhotoRecord.date} • {selectedPhotoRecord.time} น.)
                </h4>
                <p className="text-xs text-slate-500 truncate">{selectedPhotoRecord.locationName}</p>
              </div>
              <button
                type="button"
                onClick={() => setSelectedPhotoRecord(null)}
                className="p-1.5 text-slate-400 hover:text-slate-600 rounded-lg hover:bg-slate-100 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="p-3 sm:p-5 bg-slate-950 flex items-center justify-center flex-1 overflow-auto">
              <img
                src={selectedPhotoRecord.photo}
                alt="ยืนยันตัวตน"
                className="w-full h-auto max-h-[75vh] object-contain rounded-2xl"
              />
            </div>
            <div className="p-3.5 sm:px-6 bg-slate-50 border-t border-slate-100 flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => handleDownloadPhoto(selectedPhotoRecord)}
                className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold rounded-xl transition flex items-center gap-1.5 cursor-pointer"
              >
                <Download className="w-4 h-4" />
                <span>ดาวน์โหลดรูปภาพ (.jpg)</span>
              </button>
              <button
                type="button"
                onClick={() => setSelectedPhotoRecord(null)}
                className="px-4 py-2 bg-slate-800 text-white text-xs rounded-xl hover:bg-slate-900 transition cursor-pointer"
              >
                ปิดหน้าต่าง
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Map Modal */}
      {selectedLocation && (
        <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4 overflow-y-auto">
          <div className="bg-white rounded-3xl max-w-lg w-full overflow-hidden shadow-2xl relative animate-in fade-in zoom-in-95 duration-200 max-h-[92dvh] flex flex-col my-auto">
            <div className="p-4 flex items-center justify-between border-b border-slate-100 shrink-0 gap-2">
              <div className="min-w-0">
                <h4 className="text-sm font-bold text-slate-800">พิกัดสถานที่ลงเวลา</h4>
                <p className="text-xs text-slate-500 line-clamp-1">{selectedLocation.name}</p>
              </div>
              <button
                type="button"
                onClick={() => setSelectedLocation(null)}
                className="p-1.5 text-slate-400 hover:text-slate-600 rounded-lg hover:bg-slate-100 shrink-0 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="h-60 sm:h-72 w-full bg-slate-100 relative shrink-0">
              <iframe
                title="Location Map"
                width="100%"
                height="100%"
                frameBorder="0"
                scrolling="no"
                marginHeight={0}
                marginWidth={0}
                src={`https://www.openstreetmap.org/export/embed.html?bbox=${selectedLocation.lng - 0.008}%2C${selectedLocation.lat - 0.005}%2C${selectedLocation.lng + 0.008}%2C${selectedLocation.lat + 0.005}&layer=mapnik&marker=${selectedLocation.lat}%2C${selectedLocation.lng}`}
                className="w-full h-full"
              />
            </div>
            <div className="p-3.5 sm:p-4 bg-slate-50 flex flex-wrap items-center justify-between gap-2 shrink-0">
              <a
                href={`https://www.google.com/maps?q=${selectedLocation.lat},${selectedLocation.lng}`}
                target="_blank"
                rel="noreferrer"
                className="px-3.5 py-2 bg-sky-600 text-white text-xs rounded-xl hover:bg-sky-700 transition flex items-center gap-1.5"
              >
                <ExternalLink className="w-3.5 h-3.5" /> นำทางใน Google Maps
              </a>
              <button
                type="button"
                onClick={() => setSelectedLocation(null)}
                className="px-3.5 py-2 bg-slate-200 text-slate-700 text-xs rounded-xl hover:bg-slate-300 transition cursor-pointer"
              >
                ปิด
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
