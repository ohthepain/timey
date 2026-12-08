const dayMs = 86_400_000;
const regions = {
  'af-south-1': 'Africa/Johannesburg',
  'ap-east-1': 'Asia/Hong_Kong',
  'ap-east-2': 'Asia/Taipei',
  'ap-northeast-1': 'Asia/Tokyo',
  'ap-northeast-2': 'Asia/Seoul',
  'ap-northeast-3': 'Asia/Tokyo',
  'ap-south-1': 'Asia/Kolkata',
  'ap-south-2': 'Asia/Kolkata',
  'ap-southeast-1': 'Asia/Singapore',
  'ap-southeast-2': 'Australia/Sydney',
  'ap-southeast-3': 'Asia/Jakarta',
  'ap-southeast-4': 'Australia/Melbourne',
  'ap-southeast-5': 'Asia/Kuala_Lumpur',
  'ap-southeast-6': 'Pacific/Auckland',
  'ap-southeast-7': 'Asia/Bangkok',
  'ca-central-1': 'America/Toronto',
  'ca-west-1': 'America/Edmonton',
  'cn-north-1': 'Asia/Shanghai',
  'cn-northwest-1': 'Asia/Shanghai',
  'eu-central-1': 'Europe/Berlin',
  'eu-central-2': 'Europe/Zurich',
  'eu-north-1': 'Europe/Stockholm',
  'eu-south-1': 'Europe/Rome',
  'eu-south-2': 'Europe/Madrid',
  'eu-west-1': 'Europe/Dublin',
  'eu-west-2': 'Europe/London',
  'eu-west-3': 'Europe/Paris',
  'eusc-de-east-1': 'Europe/Berlin',
  'il-central-1': 'Asia/Jerusalem',
  'me-central-1': 'Asia/Dubai',
  'me-south-1': 'Asia/Bahrain',
  'mx-central-1': 'America/Mexico_City',
  'sa-east-1': 'America/Sao_Paulo',
  'us-east-1': 'America/New_York',
  'us-east-2': 'America/New_York',
  'us-gov-east-1': 'America/New_York',
  'us-gov-west-1': 'America/Los_Angeles',
  'us-west-1': 'America/Los_Angeles',
  'us-west-2': 'America/Los_Angeles',
};

function runtimeRegion(env) {
  if (env.AWS_EXECUTION_ENV || env.ECS_CONTAINER_METADATA_URI_V4) return env.AWS_REGION;
}

export function projectReportingZone(env = process.env) {
  const region = env.FACTORY_AWS_REGION || runtimeRegion(env);
  if (Object.hasOwn(regions, region)) return regions[region];
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

function wallTime(format, instant) {
  const [year, month, day, hour, minute, second] = format.format(instant).match(/\d+/g).map(Number);
  return Date.UTC(year, month - 1, day, hour, minute, second);
}

function reportingStart(format, calendarStart) {
  const approximate = calendarStart * 2 - wallTime(format, calendarStart);
  return approximate + calendarStart - wallTime(format, approximate);
}

export function projectReportingDays(now, timeZone) {
  const format = new Intl.DateTimeFormat('sv-SE', {
    timeZone,
    dateStyle: 'short',
    timeStyle: 'medium',
  });
  const hourMs = 3_600_000;
  const today = Math.floor((wallTime(format, now) - 6 * hourMs) / dayMs) * dayMs;
  const dates = Array.from({ length: 8 }, (_, index) => today + (index - 6) * dayMs);
  const starts = dates.map((date) => reportingStart(format, date + 6 * hourMs));
  return dates.slice(0, -1).map((date, index) => ({
    date: new Date(date).toISOString().slice(0, 10),
    from: starts[index],
    until: Math.min(now, starts[index + 1]),
  }));
}
