import React, { useMemo, useState } from 'react';
import {
  ResponsiveContainer,
  AreaChart,
  Area,
  BarChart,
  Bar,
  PieChart,
  Pie,
  Cell,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
} from 'recharts';
import { BarChart3, Building2, Clock, TrendingUp, Award } from 'lucide-react';
import {
  AttendanceRecord,
  Department,
  User,
  isEmployeeRole,
  isVolunteerRole,
  isAdminRole,
} from '../types';
import { getThaiDateOffsetStr, getThaiDateTime } from '../utils/thaiTime';

interface DashboardAnalyticsProps {
  users: User[];
  departments: Department[];
  records: AttendanceRecord[];
  standardCheckIn: string;
}

const DEPT_COLORS = [
  '#4f46e5',
  '#10b981',
  '#0ea5e9',
  '#f59e0b',
  '#8b5cf6',
  '#ec4899',
  '#14b8a6',
  '#f97316',
  '#6366f1',
];

function summarizeEarliestUserDays(checkInRecs: AttendanceRecord[], standardCheckIn: string) {
  const earliestByUserDay = new Map<string, AttendanceRecord>();
  for (const r of checkInRecs) {
    if (r.type !== 'check_in' || !r.date || !r.userId) continue;
    const key = `${r.date}::${r.userId}`;
    const existing = earliestByUserDay.get(key);
    if (!existing || (r.time || '99:99:99') < (existing.time || '99:99:99')) {
      earliestByUserDay.set(key, r);
    }
  }
  const uniqueEntries = Array.from(earliestByUserDay.values());
  return {
    employeeCheckIns: uniqueEntries.filter((r) => isEmployeeRole(r.userRole)).length,
    volunteerCheckIns: uniqueEntries.filter((r) => isVolunteerRole(r.userRole)).length,
    adminCheckIns: uniqueEntries.filter((r) => isAdminRole(r.userRole)).length,
    totalUniqueCheckIns: uniqueEntries.length,
    lateCount: uniqueEntries.filter((r) => (r.time || '').slice(0, 5) > standardCheckIn).length,
  };
}

export const DashboardAnalytics: React.FC<DashboardAnalyticsProps> = ({
  users,
  departments,
  records,
  standardCheckIn,
}) => {
  const [trendRange, setTrendRange] = useState<'7d' | '14d' | '30d' | '12m'>('14d');
  const [deptFilterWindow, setDeptFilterWindow] = useState<'all' | '30d' | 'today'>('all');

  const thaiNow = getThaiDateTime();
  const todayStr = thaiNow.dateStr;
  const thirtyDaysAgo = getThaiDateOffsetStr(30);

  // 1. Daily / Monthly Check-In & Check-Out Trends
  const trendData = useMemo(() => {
    if (trendRange === '12m') {
      const [curYear, curMonth] = todayStr.split('-').map(Number);
      const thaiMonths = [
        'ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.',
        'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.',
      ];
      const items: {
        label: string;
        เข้างานทั้งหมด: number;
        พนักงาน: number;
        อาสาสมัคร: number;
        ออกงาน: number;
        มาสาย: number;
      }[] = [];

      for (let i = 11; i >= 0; i--) {
        const d = new Date(Date.UTC(curYear, curMonth - 1 - i, 1));
        const y = d.getUTCFullYear();
        const m = d.getUTCMonth() + 1;
        const ym = `${y}-${String(m).padStart(2, '0')}`;
        const mIn = records.filter((r) => (r.date || '').startsWith(ym) && r.type === 'check_in');
        const mOut = records.filter((r) => (r.date || '').startsWith(ym) && r.type === 'check_out');
        const summary = summarizeEarliestUserDays(mIn, standardCheckIn);
        items.push({
          label: `${thaiMonths[m - 1]} ${String(y + 543).slice(-2)}`,
          เข้างานทั้งหมด: mIn.length,
          พนักงาน: summary.employeeCheckIns,
          อาสาสมัคร: summary.volunteerCheckIns,
          ออกงาน: mOut.length,
          มาสาย: summary.lateCount,
        });
      }
      return items;
    }

    const days = trendRange === '7d' ? 7 : trendRange === '30d' ? 30 : 14;
    const items: {
      label: string;
      เข้างานทั้งหมด: number;
      พนักงาน: number;
      อาสาสมัคร: number;
      ออกงาน: number;
      มาสาย: number;
    }[] = [];
    for (let offset = days - 1; offset >= 0; offset--) {
      const dStr = getThaiDateOffsetStr(offset);
      const dayIn = records.filter((r) => r.date === dStr && r.type === 'check_in');
      const dayOut = records.filter((r) => r.date === dStr && r.type === 'check_out');
      const summary = summarizeEarliestUserDays(dayIn, standardCheckIn);
      items.push({
        label: dStr.slice(5), // MM-DD
        เข้างานทั้งหมด: dayIn.length,
        พนักงาน: summary.employeeCheckIns,
        อาสาสมัคร: summary.volunteerCheckIns,
        ออกงาน: dayOut.length,
        มาสาย: summary.lateCount,
      });
    }
    return items;
  }, [records, trendRange, todayStr, standardCheckIn]);

  // 2. Department-wide attendance distribution
  const departmentDistribution = useMemo(() => {
    const scoped = records.filter((r) => {
      if (deptFilterWindow === 'today') return r.date === todayStr;
      if (deptFilterWindow === '30d') return r.date >= thirtyDaysAgo;
      return true;
    });

    const map = new Map<
      string,
      {
        id: string;
        name: string;
        shortName: string;
        color: string;
        memberCount: number;
        checkIn: number;
        checkOut: number;
        total: number;
        uniqueUsers: Set<string>;
      }
    >();

    departments.forEach((d, idx) => {
      const memberCount = users.filter((u) => u.departmentId === d.id).length;
      const shortName = d.name.length > 16 ? `${d.name.slice(0, 15)}…` : d.name;
      map.set(d.id, {
        id: d.id,
        name: d.name,
        shortName,
        color: d.color || DEPT_COLORS[idx % DEPT_COLORS.length],
        memberCount,
        checkIn: 0,
        checkOut: 0,
        total: 0,
        uniqueUsers: new Set<string>(),
      });
    });

    for (const r of scoped) {
      const deptId = r.departmentId || 'dep_general';
      let item = map.get(deptId);
      if (!item) {
        const name = r.departmentName || 'ทั่วไป';
        item = {
          id: deptId,
          name,
          shortName: name.length > 16 ? `${name.slice(0, 15)}…` : name,
          color: DEPT_COLORS[map.size % DEPT_COLORS.length],
          memberCount: users.filter((u) => u.departmentId === deptId).length,
          checkIn: 0,
          checkOut: 0,
          total: 0,
          uniqueUsers: new Set<string>(),
        };
        map.set(deptId, item);
      }
      if (r.type === 'check_in') item.checkIn += 1;
      else if (r.type === 'check_out') item.checkOut += 1;
      item.total += 1;
      if (r.userId) item.uniqueUsers.add(r.userId);
    }

    return Array.from(map.values())
      .map((item) => ({
        id: item.id,
        name: item.name,
        shortName: item.shortName,
        color: item.color,
        สมาชิก: item.memberCount,
        เข้างาน: item.checkIn,
        ออกงาน: item.checkOut,
        ผู้ลงเวลาไม่ซ้ำคน: item.uniqueUsers.size,
        รวมทั้งหมด: item.total,
      }))
      .sort((a, b) => b.รวมทั้งหมด - a.รวมทั้งหมด || b.สมาชิก - a.สมาชิก);
  }, [departments, users, records, deptFilterWindow, todayStr, thirtyDaysAgo]);

  const pieData = useMemo(
    () =>
      departmentDistribution
        .filter((d) => d.รวมทั้งหมด > 0)
        .map((d) => ({
          name: d.name,
          value: d.รวมทั้งหมด,
          color: d.color,
        })),
    [departmentDistribution]
  );

  // 3. Pattern insights for Managers
  const insights = useMemo(() => {
    const checkIns = records.filter((r) => r.type === 'check_in');
    const checkOuts = records.filter((r) => r.type === 'check_out');
    const summary = summarizeEarliestUserDays(checkIns, standardCheckIn);
    const onTimePct =
      summary.totalUniqueCheckIns > 0
        ? Math.round(((summary.totalUniqueCheckIns - summary.lateCount) / summary.totalUniqueCheckIns) * 100)
        : 100;

    // Peak check-in hour
    const hourBuckets = new Map<number, number>();
    for (const r of checkIns) {
      const hr = parseInt((r.time || '').slice(0, 2), 10);
      if (Number.isFinite(hr) && hr >= 0 && hr <= 23) {
        hourBuckets.set(hr, (hourBuckets.get(hr) || 0) + 1);
      }
    }
    let peakHour = -1;
    let peakCount = 0;
    for (const [hr, cnt] of hourBuckets.entries()) {
      if (cnt > peakCount) {
        peakCount = cnt;
        peakHour = hr;
      }
    }
    const peakWindow =
      peakHour >= 0
        ? `${String(peakHour).padStart(2, '0')}:00 - ${String((peakHour + 1) % 24).padStart(2, '0')}:00 น.`
        : '-';

    const topDept = departmentDistribution.find((d) => d.รวมทั้งหมด > 0);
    return {
      totalCheckIns: checkIns.length,
      totalCheckOuts: checkOuts.length,
      onTimePct,
      peakWindow,
      topDeptName: topDept?.name || '-',
      topDeptCount: topDept?.รวมทั้งหมด || 0,
    };
  }, [records, standardCheckIn, departmentDistribution]);

  return (
    <div className="bg-white rounded-3xl border border-slate-200 p-4 sm:p-6 shadow-xs space-y-5">
      {/* Header */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div>
          <h3 className="font-bold text-slate-900 text-sm sm:text-base flex items-center gap-2">
            <BarChart3 className="w-5 h-5 text-indigo-600 shrink-0" />
            <span>Dashboard Analytics — แนวโน้มการลงเวลาและการกระจายรายแผนก</span>
          </h3>
          <p className="text-xs text-slate-500 mt-0.5">
            วิเคราะห์พฤติกรรมการลงเวลาเข้า-ออกรายวัน ความตรงต่อเวลา และสัดส่วนการปฏิบัติงานของแต่ละแผนกแบบโต้ตอบได้
          </p>
        </div>

        <div className="bg-slate-100 p-1 rounded-xl inline-flex items-center gap-1 text-xs font-semibold self-start">
          {(
            [
              { id: '7d', label: '7 วัน' },
              { id: '14d', label: '14 วัน' },
              { id: '30d', label: '30 วัน' },
              { id: '12m', label: '12 เดือน' },
            ] as const
          ).map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setTrendRange(item.id)}
              className={`px-3 py-1.5 rounded-lg transition cursor-pointer ${
                trendRange === item.id ? 'bg-white text-indigo-700 shadow-2xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      {/* Insight Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5">
        <div className="p-3 rounded-2xl bg-indigo-50/70 border border-indigo-100">
          <div className="text-[11px] font-semibold text-indigo-700 flex items-center gap-1">
            <TrendingUp className="w-3.5 h-3.5" /> สัดส่วนเข้า-ออกสะสม
          </div>
          <div className="text-base font-bold text-slate-900 mt-0.5 tabular-nums">
            เข้า {insights.totalCheckIns} • ออก {insights.totalCheckOuts}
          </div>
          <div className="text-[10px] text-slate-500">รวมทั้งหมด {records.length} รายการ</div>
        </div>

        <div className="p-3 rounded-2xl bg-emerald-50/70 border border-emerald-100">
          <div className="text-[11px] font-semibold text-emerald-700 flex items-center gap-1">
            <Clock className="w-3.5 h-3.5" /> อัตราตรงต่อเวลา
          </div>
          <div className="text-base font-bold text-emerald-900 mt-0.5 tabular-nums">{insights.onTimePct}%</div>
          <div className="text-[10px] text-emerald-700">เกณฑ์เข้างาน {standardCheckIn} น.</div>
        </div>

        <div className="p-3 rounded-2xl bg-sky-50/70 border border-sky-100">
          <div className="text-[11px] font-semibold text-sky-700 flex items-center gap-1">
            <Clock className="w-3.5 h-3.5" /> ช่วงเวลาเข้างานหนาแน่น
          </div>
          <div className="text-base font-bold text-slate-900 mt-0.5 font-mono">{insights.peakWindow}</div>
          <div className="text-[10px] text-slate-500">เวลาที่ลงเวลาเข้ามากที่สุด</div>
        </div>

        <div className="p-3 rounded-2xl bg-amber-50/70 border border-amber-100">
          <div className="text-[11px] font-semibold text-amber-700 flex items-center gap-1">
            <Award className="w-3.5 h-3.5" /> แผนกที่ลงเวลาสูงสุด
          </div>
          <div className="text-sm font-bold text-slate-900 mt-0.5 truncate">{insights.topDeptName}</div>
          <div className="text-[10px] text-amber-700">{insights.topDeptCount} ครั้ง</div>
        </div>
      </div>

      {/* Charts Grid */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-5">
        {/* Left: Daily Check-In & Check-Out Trend AreaChart */}
        <div className="xl:col-span-7 bg-slate-50/60 rounded-2xl border border-slate-200/80 p-3.5 sm:p-4 space-y-3 min-w-0">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h4 className="text-xs sm:text-sm font-bold text-slate-800">
                แนวโน้มการลงเวลาเข้า-ออกงานและมาสาย ({trendRange === '12m' ? 'รายเดือน 12 เดือน' : `รายวัน ${trendRange}`})
              </h4>
              <p className="text-[11px] text-slate-500">
                แสดงจำนวนการเข้างาน ออกงาน และแนวโน้มการมาสายในแต่ละช่วงเวลา
              </p>
            </div>
          </div>

          <div className="h-72 w-full min-w-0">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={trendData} margin={{ top: 10, right: 12, left: -16, bottom: 0 }}>
                <defs>
                  <linearGradient id="gradCheckIn" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#10b981" stopOpacity={0.35} />
                    <stop offset="95%" stopColor="#10b981" stopOpacity={0.02} />
                  </linearGradient>
                  <linearGradient id="gradCheckOut" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#6366f1" stopOpacity={0.3} />
                    <stop offset="95%" stopColor="#6366f1" stopOpacity={0.02} />
                  </linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                <XAxis dataKey="label" tick={{ fontSize: 11, fill: '#64748b' }} />
                <YAxis allowDecimals={false} tick={{ fontSize: 11, fill: '#64748b' }} />
                <Tooltip
                  contentStyle={{
                    borderRadius: '12px',
                    border: '1px solid #e2e8f0',
                    fontSize: '12px',
                    boxShadow: '0 8px 24px rgba(15, 23, 42, 0.08)',
                  }}
                />
                <Legend wrapperStyle={{ fontSize: '11px' }} />
                <Area
                  type="monotone"
                  dataKey="เข้างานทั้งหมด"
                  stroke="#10b981"
                  strokeWidth={2.5}
                  fill="url(#gradCheckIn)"
                />
                <Area
                  type="monotone"
                  dataKey="ออกงาน"
                  stroke="#6366f1"
                  strokeWidth={2}
                  fill="url(#gradCheckOut)"
                />
                <Area
                  type="monotone"
                  dataKey="มาสาย"
                  stroke="#f59e0b"
                  strokeWidth={2}
                  fillOpacity={0}
                />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </div>

        {/* Right: Department-Wide Attendance Distribution */}
        <div className="xl:col-span-5 bg-slate-50/60 rounded-2xl border border-slate-200/80 p-3.5 sm:p-4 space-y-3 min-w-0">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h4 className="text-xs sm:text-sm font-bold text-slate-800 flex items-center gap-1.5">
                <Building2 className="w-4 h-4 text-indigo-600" />
                <span>การกระจายการลงเวลารายแผนก</span>
              </h4>
              <p className="text-[11px] text-slate-500">เปรียบเทียบเข้างานและออกงานทุกแผนก</p>
            </div>
            <div className="inline-flex items-center gap-1 bg-white p-0.5 rounded-lg border border-slate-200 text-[10px] font-semibold">
              <button
                type="button"
                onClick={() => setDeptFilterWindow('all')}
                className={`px-2 py-1 rounded cursor-pointer ${
                  deptFilterWindow === 'all' ? 'bg-indigo-600 text-white' : 'text-slate-600'
                }`}
              >
                ทั้งหมด
              </button>
              <button
                type="button"
                onClick={() => setDeptFilterWindow('30d')}
                className={`px-2 py-1 rounded cursor-pointer ${
                  deptFilterWindow === '30d' ? 'bg-indigo-600 text-white' : 'text-slate-600'
                }`}
              >
                30 วัน
              </button>
              <button
                type="button"
                onClick={() => setDeptFilterWindow('today')}
                className={`px-2 py-1 rounded cursor-pointer ${
                  deptFilterWindow === 'today' ? 'bg-indigo-600 text-white' : 'text-slate-600'
                }`}
              >
                วันนี้
              </button>
            </div>
          </div>

          <div className="h-72 w-full min-w-0">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart
                data={departmentDistribution}
                layout="vertical"
                margin={{ top: 4, right: 16, left: 8, bottom: 0 }}
              >
                <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                <XAxis type="number" allowDecimals={false} tick={{ fontSize: 11, fill: '#64748b' }} />
                <YAxis
                  type="category"
                  dataKey="shortName"
                  width={110}
                  tick={{ fontSize: 10, fill: '#334155' }}
                />
                <Tooltip
                  contentStyle={{
                    borderRadius: '12px',
                    border: '1px solid #e2e8f0',
                    fontSize: '12px',
                  }}
                />
                <Legend wrapperStyle={{ fontSize: '11px' }} />
                <Bar dataKey="เข้างาน" stackId="att" fill="#10b981" radius={[0, 0, 0, 0]} />
                <Bar dataKey="ออกงาน" stackId="att" fill="#f43f5e" radius={[0, 4, 4, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>
      </div>

      {/* Bottom: Department Share Donut + Breakdown */}
      {pieData.length > 0 && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-center bg-slate-50/50 rounded-2xl border border-slate-200/70 p-3.5 sm:p-4">
          <div className="lg:col-span-5 h-56 w-full min-w-0">
            <ResponsiveContainer width="100%" height="100%">
              <PieChart>
                <Pie
                  data={pieData}
                  dataKey="value"
                  nameKey="name"
                  cx="50%"
                  cy="50%"
                  innerRadius={48}
                  outerRadius={78}
                  paddingAngle={2}
                >
                  {pieData.map((entry, idx) => (
                    <Cell key={`dept-cell-${idx}`} fill={entry.color} />
                  ))}
                </Pie>
                <Tooltip
                  contentStyle={{
                    borderRadius: '12px',
                    border: '1px solid #e2e8f0',
                    fontSize: '12px',
                  }}
                />
              </PieChart>
            </ResponsiveContainer>
          </div>

          <div className="lg:col-span-7 grid grid-cols-1 sm:grid-cols-2 gap-2">
            {departmentDistribution.map((dept) => (
              <div
                key={dept.id}
                className="flex items-center justify-between gap-2 bg-white px-3 py-2 rounded-xl border border-slate-200/80 text-xs"
              >
                <div className="flex items-center gap-2 min-w-0">
                  <span
                    className="w-2.5 h-2.5 rounded-full shrink-0"
                    style={{ backgroundColor: dept.color }}
                  />
                  <span className="font-semibold text-slate-800 truncate">{dept.name}</span>
                </div>
                <div className="text-[11px] font-mono text-slate-600 shrink-0">
                  เข้า {dept.เข้างาน} • ออก {dept.ออกงาน} ({dept.ผู้ลงเวลาไม่ซ้ำคน}/{dept.สมาชิก} คน)
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
