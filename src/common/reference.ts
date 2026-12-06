// Static reference data for the (fictional) Saptagiri exam. It changes once a
// year at most, so it ships as code rather than living in one service's DB.

export const DISTRICTS = [
  'Amaravati', 'Bhadrachal', 'Chandragiri', 'Dharmapuri', 'Eluru', 'Gandikota',
  'Hampi', 'Indrakeeladri', 'Jogulamba', 'Kondapalli', 'Lepakshi', 'Mantralayam',
  'Nagarjuna', 'Orvakal', 'Penukonda', 'Rajahmundry', 'Srisailam', 'Tirumala',
  'Udayagiri', 'Vijayapuri', 'Warangal', 'Yadagiri', 'Annavaram', 'Bheemili',
  'Chirala', 'Draksharamam', 'Ghanpur', 'Horsley', 'Kurnool', 'Machilipatnam',
] as const; // 30 districts, ids 1..30

export const districtName = (id: number) => DISTRICTS[id - 1] ?? `District ${id}`;

export const SHIFTS = [
  { id: 1, label: 'Day 1, 09:30-12:00', date: '2027-02-13', start: '09:30' },
  { id: 2, label: 'Day 1, 14:30-17:00', date: '2027-02-13', start: '14:30' },
  { id: 3, label: 'Day 2, 09:30-12:00', date: '2027-02-14', start: '09:30' },
] as const;

export const QUESTIONS_PER_PAPER = 150;
export const OPTIONS = ['A', 'B', 'C', 'D'] as const;

export const FEES = {
  examFee: 500,
  objectionPerQuestion: 100,
};

const DEPARTMENT_NAMES = [
  'Revenue', 'Police', 'Health', 'School Education', 'Higher Education', 'Agriculture',
  'Irrigation', 'Panchayat Raj', 'Municipal Admin', 'Transport', 'Forest', 'Fisheries',
  'Animal Husbandry', 'Labour', 'Industries', 'Energy', 'Roads & Buildings', 'Housing',
  'Social Welfare', 'Tribal Welfare', 'Women & Child', 'Minority Welfare', 'Sports',
  'Tourism', 'Culture', 'Endowments', 'Excise', 'Commercial Taxes', 'Treasury',
  'Registration', 'Survey', 'Civil Supplies', 'Cooperation', 'Fire Services',
  'Prisons', 'Information', 'Planning', 'Legal Metrology', 'Mines', 'Sericulture',
]; // 40 departments

export interface Department {
  code: string;
  name: string;
  posts: number;
}

// Split the total vacancies across departments with a fixed, uneven pattern
// (some departments recruit far more than others). Deterministic.
export function departmentRoster(totalPosts = Number(process.env.TOTAL_POSTS ?? 3200)): Department[] {
  const weights = DEPARTMENT_NAMES.map((_, i) => 1 + ((i * 7) % 5));
  const sum = weights.reduce((a, b) => a + b, 0);
  const posts = weights.map((w) => Math.floor((w / sum) * totalPosts));
  let left = totalPosts - posts.reduce((a, b) => a + b, 0);
  for (let i = 0; left > 0; i = (i + 1) % posts.length, left--) posts[i]++;
  return DEPARTMENT_NAMES.map((name, i) => ({
    code: `D${String(i + 1).padStart(2, '0')}`,
    name,
    posts: posts[i],
  }));
}

export const HUBS = Array.from({ length: 30 }, (_, i) => ({
  id: `HUB${String(i + 1).padStart(2, '0')}`,
  district: i + 1,
}));
