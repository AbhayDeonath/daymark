'use strict';

const STORE_KEY = 'daymark.v1';
const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const pad = value => String(value).padStart(2, '0');
const dateKey = date => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
const todayKey = () => dateKey(new Date());

const dateFromKey = key => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key));
  if (!match) return null;

  const date = new Date(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    12
  );

  return date.getFullYear() === Number(match[1]) &&
    date.getMonth() === Number(match[2]) - 1 &&
    date.getDate() === Number(match[3])
    ? date
    : null;
};

const addDays = (date, amount) => {
  const next = new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate(),
    12
  );

  next.setDate(next.getDate() + amount);
  return next;
};

const fmt = (date, options) =>
  new Intl.DateTimeFormat(undefined, options).format(date);

const uid = () =>
  globalThis.crypto?.randomUUID
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(16).slice(2)}`;

const escapeHTML = value =>
  String(value).replace(/[&<>"']/g, char => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[char]));


function isPlainObject(value) {
  return value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value);
}


function normalizeState(raw) {
  if (
    !isPlainObject(raw) ||
    !Array.isArray(raw.habits) ||
    !isPlainObject(raw.checks)
  ) {
    throw new Error('Invalid Daymark backup format.');
  }

  const habits = raw.habits
    .filter(item => isPlainObject(item))
    .map(item => {
      const days = Array.isArray(item.days)
        ? [...new Set(
          item.days
            .map(Number)
            .filter(day =>
              Number.isInteger(day) &&
              day >= 0 &&
              day <= 6
            )
        )]
        : [0, 1, 2, 3, 4, 5, 6];

      const weeklyGoal = Number(item.weeklyGoal);

      return {
        id: String(item.id || uid()),
        name: String(item.name || '').trim().slice(0, 48),
        category: String(item.category || 'Personal').slice(0, 32),
        days: days.length ? days : [0, 1, 2, 3, 4, 5, 6],
        weeklyGoal: Number.isInteger(weeklyGoal) && weeklyGoal >= 1 && weeklyGoal <= days.length
          ? weeklyGoal
          : 0,
        created: dateFromKey(item.created) ? item.created : todayKey(),
        archived: Boolean(item.archived)
      };
    })
    .filter(habit => habit.name);

  const validIds = new Set(habits.map(habit => habit.id));
  const checks = {};

  for (const [key, ids] of Object.entries(raw.checks)) {
    if (!dateFromKey(key) || !Array.isArray(ids)) continue;

    const valid = [
      ...new Set(
        ids.map(String).filter(id => validIds.has(id))
      )
    ];

    if (valid.length) {
      checks[key] = valid;
    }
  }

  // Older V1 backups do not contain skips or notes. Missing fields are
  // treated as empty so existing backups remain fully compatible.
  const skips = {};
  const sourceSkips = isPlainObject(raw.skips) ? raw.skips : {};

  for (const [key, ids] of Object.entries(sourceSkips)) {
    if (!dateFromKey(key) || !Array.isArray(ids)) continue;

    const valid = [...new Set(ids.map(String).filter(id => validIds.has(id)))]
      .filter(id => !checks[key]?.includes(id));

    if (valid.length) skips[key] = valid;
  }

  const notes = {};
  const sourceNotes = isPlainObject(raw.notes) ? raw.notes : {};

  for (const [key, value] of Object.entries(sourceNotes)) {
    if (!dateFromKey(key) || typeof value !== 'string') continue;
    const note = value.trim().slice(0, 500);
    if (note) notes[key] = note;
  }

  const sourceProfile = isPlainObject(raw.profile) ? raw.profile : {};
  const rawAge = String(sourceProfile.age ?? '').trim();
  const parsedAge = rawAge ? Number(rawAge) : '';

  const profile = {
    name: String(sourceProfile.name || '').trim().slice(0, 40),
    age: Number.isInteger(parsedAge) && parsedAge >= 1 && parsedAge <= 120
      ? String(parsedAge)
      : '',
    bio: String(sourceProfile.bio || '').trim().slice(0, 240)
  };

  return { habits, checks, skips, notes, profile };
}


function loadState() {
  try {
    const raw = localStorage.getItem(STORE_KEY);

    if (!raw) {
      return {
        habits: [],
        checks: {},
        skips: {},
        notes: {},
        profile: { name: '', age: '', bio: '' }
      };
    }

    return normalizeState(JSON.parse(raw));
  } catch (error) {
    console.warn('Daymark could not load saved data:', error);
    return {
      habits: [],
      checks: {},
      skips: {},
      notes: {},
      profile: { name: '', age: '', bio: '' }
    };
  }
}


let state = loadState();
let editingId = null;
let selectedDays = [0, 1, 2, 3, 4, 5, 6];
let selectedDate = todayKey();
let noteEditorDate = todayKey();
let noteDirty = false;
let calendarMonth = new Date(new Date().getFullYear(), new Date().getMonth(), 1, 12);
let toastTimer = null;


/* ---------------------------------------
   STORAGE
--------------------------------------- */

function persist() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(state));
    return true;
  } catch (error) {
    console.error('Daymark could not save data:', error);
    notify('Browser storage is unavailable. Export a backup before leaving.');
    return false;
  }
}


function save() {
  persist();
  render();
}


/* ---------------------------------------
   HABIT DATA
--------------------------------------- */

function isScheduled(habit, key) {
  const date = dateFromKey(key);
  return Boolean(date && habit.days.includes(date.getDay()));
}


function isDone(habitId, key) {
  return Boolean(state.checks[key]?.includes(habitId));
}


function isSkipped(habitId, key) {
  return Boolean(state.skips?.[key]?.includes(habitId));
}


function setDone(habitId, key, done) {
  if (key > todayKey()) {
    return notify('Future dates cannot be marked complete.');
  }

  const existing = state.checks[key] || [];

  const next = done
    ? [...new Set([...existing, habitId])]
    : existing.filter(id => id !== habitId);

  if (next.length) {
    state.checks[key] = next;
  } else {
    delete state.checks[key];
  }

  // A date can only be completed or skipped for a habit, never both.
  state.skips[key] = (state.skips[key] || []).filter(id => id !== habitId);
  if (!state.skips[key].length) delete state.skips[key];

  save();
}


function setSkipped(habitId, key, skipped) {
  if (key > todayKey()) {
    return notify('Future dates cannot be skipped.');
  }

  if (!state.skips) state.skips = {};
  if (!state.checks) state.checks = {};

  const existing = state.skips[key] || [];
  const next = skipped
    ? [...new Set([...existing, habitId])]
    : existing.filter(id => id !== habitId);

  if (next.length) state.skips[key] = next;
  else delete state.skips[key];

  if (skipped) {
    state.checks[key] = (state.checks[key] || []).filter(id => id !== habitId);
    if (!state.checks[key].length) delete state.checks[key];
  }

  save();
}


function activeHabits() {
  return state.habits.filter(habit => !habit.archived);
}


function scheduledHabits(key) {
  return activeHabits().filter(habit => isScheduled(habit, key));
}


function checkins(key) {
  return state.checks[key] || [];
}


/* ---------------------------------------
   STREAK CALCULATIONS
--------------------------------------- */

// If today's scheduled check-in is still pending,
// keep yesterday's streak alive until the day ends.

function currentStreak(habit) {
  let cursor = new Date();

  if (
    isScheduled(habit, dateKey(cursor)) &&
    !isDone(habit.id, dateKey(cursor))
  ) {
    cursor = addDays(cursor, -1);
  }

  let count = 0;

  for (let i = 0; i < 3660; i += 1) {
    const key = dateKey(cursor);

    if (key < habit.created) break;

    if (isScheduled(habit, key)) {
      if (isDone(habit.id, key)) {
        count += 1;
      } else if (!isSkipped(habit.id, key)) {
        break;
      }
    }

    cursor = addDays(cursor, -1);
  }

  return count;
}


function longestStreak(habit) {
  const earliestCheck = Object.keys(state.checks)
    .filter(key => checkins(key).includes(habit.id))
    .sort()[0];

  const startKey =
    earliestCheck && earliestCheck < habit.created
      ? earliestCheck
      : habit.created;

  let cursor = dateFromKey(startKey) || new Date();
  const end = new Date();

  let run = 0;
  let best = 0;
  let guard = 0;

  while (cursor <= end && guard < 36600) {
    const key = dateKey(cursor);

    if (isScheduled(habit, key)) {
      if (isDone(habit.id, key)) {
        run += 1;
        best = Math.max(best, run);
      } else if (!isSkipped(habit.id, key)) {
        run = 0;
      }
    }

    cursor = addDays(cursor, 1);
    guard += 1;
  }

  return best;
}


function weekKeys(reference = todayKey()) {
  const today = dateFromKey(reference) || dateFromKey(todayKey());
  const daysSinceMonday = (today.getDay() + 6) % 7;
  const monday = addDays(today, -daysSinceMonday);

  return Array.from(
    { length: 7 },
    (_, index) => dateKey(addDays(monday, index))
  );
}


function setSelectedDate(key) {
  if (!dateFromKey(key) || key > todayKey()) return false;

  if (key !== selectedDate && noteDirty) {
    const discard = confirm('You have an unsaved daily note. Discard it and change the date?');
    if (!discard) return false;
  }

  selectedDate = key;
  noteEditorDate = key;
  noteDirty = false;
  $('#selected-date').value = key;
  updateSelectedDateLabel();
  return true;
}


function weeklyCompletionCount(habit, keys = weekKeys()) {
  return keys.filter(key =>
    key >= habit.created && isScheduled(habit, key) && isDone(habit.id, key)
  ).length;
}


function dateSummary(key) {
  const habits = activeHabits().filter(habit =>
    key >= habit.created && isScheduled(habit, key)
  );
  const completed = habits.filter(habit => isDone(habit.id, key)).length;
  const skipped = habits.filter(habit => isSkipped(habit.id, key)).length;
  const pending = habits.length - completed - skipped;

  let status = 'none';
  if (habits.length) {
    if (pending === 0 && skipped === 0) status = 'complete';
    else if (pending === 0 && completed === 0 && skipped > 0) status = 'rest';
    else if (completed > 0 || skipped > 0) status = 'partial';
    else if (key < todayKey()) status = 'missed';
    else status = 'pending';
  }

  return { habits, completed, skipped, pending, status };
}


/* ---------------------------------------
   PERSONAL PROFILE
--------------------------------------- */

function updateHomeGreeting() {
  const name = state.profile?.name || '';
  $('#hero-name').textContent = name || 'there';
}

function renderProfile() {
  const profile = state.profile || { name: '', age: '', bio: '' };
  const ageLabel = profile.age ? `${profile.age} years old` : 'Age not added';

  $('#profile-display-name').textContent = profile.name || 'Your name';
  $('#profile-display-age').textContent = ageLabel;
  $('#profile-display-bio').textContent = profile.bio || 'Your bio will appear here. Add a few words about yourself.';
}

function syncProfileForm() {
  const profile = state.profile || { name: '', age: '', bio: '' };
  $('#profile-name').value = profile.name || '';
  $('#profile-age').value = profile.age || '';
  $('#profile-bio').value = profile.bio || '';
}

function saveProfile(event) {
  event.preventDefault();

  const name = $('#profile-name').value.trim();
  const ageValue = $('#profile-age').value.trim();
  const bio = $('#profile-bio').value.trim();
  const age = ageValue ? Number(ageValue) : '';

  if (!name) {
    $('#profile-name').focus();
    return notify('Please add your name first.');
  }

  if (ageValue && (!Number.isInteger(age) || age < 1 || age > 120)) {
    $('#profile-age').focus();
    return notify('Enter a valid age between 1 and 120.');
  }

  state.profile = {
    name: name.slice(0, 40),
    age: age === '' ? '' : String(age),
    bio: bio.slice(0, 240)
  };

  save();
  syncProfileForm();
  notify('Your profile has been saved.');
}


/* ---------------------------------------
   INITIALIZATION
--------------------------------------- */

function icons() {
  if (window.lucide?.createIcons) {
    window.lucide.createIcons();
  }
}


function init() {
  const today = todayKey();

  $('#top-date').textContent = fmt(new Date(), {
    weekday: 'short',
    month: 'short',
    day: 'numeric'
  });

  $('#selected-date').max = today;
  $('#selected-date').value = today;
  calendarMonth = new Date(new Date().getFullYear(), new Date().getMonth(), 1, 12);

  updateSelectedDateLabel();
  enhanceDropdowns();

  const hour = new Date().getHours();

  $('#greeting').textContent =
    hour < 12
      ? 'A FRESH START'
      : hour < 17
        ? 'YOUR DAILY RESET'
        : 'A MOMENT FOR YOURSELF';

  updateHomeGreeting();
  renderProfile();
  bindEvents();
  render();
  icons();
}


/* ---------------------------------------
   EVENT LISTENERS
--------------------------------------- */

function bindEvents() {
  ['#add-habit', '#add-habit-two', '#empty-add', '#empty-add-all'].forEach(selector => {
    $(selector).addEventListener('click', () => openHabit());
  });

  $('#close-dialog').addEventListener('click', closeHabit);

  $('#habit-dialog').addEventListener('close', closeAllDropdowns);

  $('#cancel-dialog').addEventListener('click', closeHabit);

  $('#habit-form').addEventListener('submit', saveHabit);
  $('#profile-form').addEventListener('submit', saveProfile);
  $('#profile-reset').addEventListener('click', () => {
    syncProfileForm();
    notify('Unsaved changes discarded.');
  });

  $('#daily-note-input').addEventListener('input', () => {
    noteDirty = true;
    updateDailyNoteCount();
  });
  $('#save-daily-note').addEventListener('click', saveDailyNote);
  $('#clear-daily-note').addEventListener('click', clearDailyNote);

  $('#calendar-prev').addEventListener('click', () => {
    calendarMonth = new Date(calendarMonth.getFullYear(), calendarMonth.getMonth() - 1, 1, 12);
    renderCalendar();
  });

  $('#calendar-next').addEventListener('click', () => {
    const next = new Date(calendarMonth.getFullYear(), calendarMonth.getMonth() + 1, 1, 12);
    const current = new Date(new Date().getFullYear(), new Date().getMonth(), 1, 12);
    if (next <= current) {
      calendarMonth = next;
      renderCalendar();
    }
  });

  $('#calendar-today').addEventListener('click', () => {
    if (!setSelectedDate(todayKey())) return;
    calendarMonth = new Date(new Date().getFullYear(), new Date().getMonth(), 1, 12);
    render();
  });

  $('#calendar-open-day').addEventListener('click', () => showView('today'));

  $$('#day-picker button').forEach(button => {
    button.addEventListener('click', () => {
      const day = Number(button.dataset.day);

      selectedDays = selectedDays.includes(day)
        ? selectedDays.filter(value => value !== day)
        : [...selectedDays, day];

      button.classList.toggle(
        'selected',
        selectedDays.includes(day)
      );
    });
  });

  $$('.nav-link[data-view]').forEach(button => {
    button.addEventListener('click', () => {
      showView(button.dataset.view);
    });
  });

  $$('[data-go]').forEach(button => {
    button.addEventListener('click', () => {
      showView(button.dataset.go);
    });
  });

  $('#habit-search').addEventListener('input', renderAll);

  $('#habit-filter').addEventListener('change', renderAll);

  $('#menu-button').addEventListener('click', () => {
    $('#sidebar').classList.toggle('open');
  });

  $('#backup-button').addEventListener('click', () => {
    closeAllDropdowns();
    $('#sidebar').classList.remove('open');
    $('#backup-dialog').showModal();
  });

  $('#close-backup').addEventListener('click', () => {
    $('#backup-dialog').close();
  });

  $('#export-data').addEventListener('click', exportData);

  $('#import-data').addEventListener('change', importData);

  $('#selected-date').addEventListener('change', event => {
    const value = event.target.value;

    if (!dateFromKey(value) || value > todayKey()) {
      event.target.value = selectedDate;
      return notify('Choose today or an earlier date.');
    }

    if (!setSelectedDate(value)) {
      event.target.value = selectedDate;
      return;
    }
    calendarMonth = new Date(dateFromKey(value).getFullYear(), dateFromKey(value).getMonth(), 1, 12);
    render();
  });

  $('#jump-today').addEventListener('click', () => {
    if (!setSelectedDate(todayKey())) return;
    calendarMonth = new Date(new Date().getFullYear(), new Date().getMonth(), 1, 12);
    render();
  });

  $('#clear-data').addEventListener('click', () => {
    if (
      !confirm(
        'Delete every habit and all check-in history? This cannot be undone.'
      )
    ) {
      return;
    }

    state = {
      habits: [],
      checks: {},
      skips: {},
      notes: {},
      profile: state.profile || { name: '', age: '', bio: '' }
    };
    noteDirty = false;
    noteEditorDate = selectedDate;

    save();

    $('#backup-dialog').close();

    notify('All app data deleted.');
  });
}


/* ---------------------------------------
   CUSTOM DROPDOWNS
--------------------------------------- */

function enhanceDropdowns() {
  $$('select').forEach(select => {
    if (select.dataset.customDropdown === 'true') return;

    const wrapper = document.createElement('div');

    wrapper.className =
      `dropdown ${select.classList.contains('field-input')
        ? 'dropdown--field'
        : 'dropdown--filter'
      }`;

    wrapper.dataset.dropdown = 'true';

    select.parentNode.insertBefore(wrapper, select);
    wrapper.append(select);

    const trigger = document.createElement('button');

    trigger.type = 'button';
    trigger.className = 'dropdown-trigger';
    trigger.id = `${select.id}-trigger`;

    trigger.setAttribute('aria-haspopup', 'listbox');
    trigger.setAttribute('aria-expanded', 'false');
    trigger.setAttribute('aria-controls', `${select.id}-options`);

    trigger.setAttribute(
      'aria-label',
      select.getAttribute('aria-label') ||
      `Choose ${select.id.replaceAll('-', ' ')}`
    );

    trigger.innerHTML =
      '<span class="dropdown-value"></span>' +
      '<span class="dropdown-caret" aria-hidden="true"></span>';

    const menu = document.createElement('div');

    menu.className = 'dropdown-menu';
    menu.id = `${select.id}-options`;
    menu.setAttribute('role', 'listbox');
    menu.setAttribute(
      'aria-label',
      trigger.getAttribute('aria-label')
    );

    [...select.options].forEach(option => {
      const item = document.createElement('button');

      item.type = 'button';
      item.className = 'dropdown-option';
      item.dataset.optionValue = option.value;

      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', String(option.selected));

      item.tabIndex = -1;
      item.textContent = option.textContent;

      item.addEventListener('click', () => {
        chooseDropdownOption(select, option.value);
      });

      menu.append(item);
    });

    select.classList.add('native-select-hidden');
    select.dataset.customDropdown = 'true';
    select.tabIndex = -1;
    select.setAttribute('aria-hidden', 'true');

    wrapper.append(trigger, menu);

    trigger.addEventListener('click', () => {
      if (wrapper.classList.contains('is-open')) {
        closeDropdown(wrapper);
      } else {
        openDropdown(wrapper, false);
      }
    });

    select.addEventListener('change', () => {
      syncCustomDropdown(select);
    });

    const associatedLabel = document.querySelector(
      `label[for="${CSS.escape(select.id)}"]`
    );

    if (associatedLabel) {
      associatedLabel.htmlFor = trigger.id;
    }

    syncCustomDropdown(select);
  });


  // Close dropdown when clicking outside.
  // One document listener is used for all dropdowns.

  document.addEventListener('pointerdown', event => {
    const target =
      event.target instanceof Element
        ? event.target
        : null;

    if (!target?.closest('.dropdown')) {
      closeAllDropdowns();
    }
  });


  // Keyboard navigation.

  document.addEventListener('keydown', handleDropdownKeyboard);


  // Keep the open menu correctly positioned on resize.

  window.addEventListener('resize', () => {
    const open = $('.dropdown.is-open');

    if (open) {
      placeDropdownMenu(open);
    }
  });


  // Reposition while scrolling.

  window.addEventListener(
    'scroll',
    () => {
      const open = $('.dropdown.is-open');

      if (open) {
        placeDropdownMenu(open);
      }
    },
    true
  );
}


/* Update the visible dropdown value */

function syncCustomDropdown(select) {
  const wrapper = select.closest('.dropdown');

  if (!wrapper) return;

  const trigger = $('.dropdown-trigger', wrapper);
  const selectedOption = select.options[select.selectedIndex];

  $('.dropdown-value', trigger).textContent =
    selectedOption?.textContent || 'Select an option';

  $$('.dropdown-option', wrapper).forEach(item => {
    const selected = item.dataset.optionValue === select.value;

    item.setAttribute('aria-selected', String(selected));
    item.classList.toggle('is-selected', selected);
  });
}


/* ---------------------------------------
   DROPDOWN POSITIONING
--------------------------------------- */

function placeDropdownMenu(wrapper) {
  if (!wrapper) return;

  wrapper.classList.remove('opens-up');

  const trigger = $('.dropdown-trigger', wrapper);
  const menu = $('.dropdown-menu', wrapper);

  if (!trigger || !menu) return;

  const triggerRect = trigger.getBoundingClientRect();

  const menuHeight =
    menu.getBoundingClientRect().height ||
    Math.min(menu.scrollHeight, 240);

  const spaceBelow = window.innerHeight - triggerRect.bottom - 8;
  const spaceAbove = triggerRect.top - 8;

  // Menu normally opens directly below the trigger.
  // It opens above only when there isn't enough room below.

  if (
    menuHeight > spaceBelow &&
    spaceAbove > spaceBelow &&
    spaceAbove >= Math.min(menuHeight, 120)
  ) {
    wrapper.classList.add('opens-up');
  }
}


/* ---------------------------------------
   OPEN / CLOSE DROPDOWNS
--------------------------------------- */

function openDropdown(wrapper, focusOption = false) {
  closeAllDropdowns();

  wrapper.classList.add('is-open');

  const trigger = $('.dropdown-trigger', wrapper);

  trigger.setAttribute('aria-expanded', 'true');

  placeDropdownMenu(wrapper);

  if (focusOption) {
    const select = $('select', wrapper);

    const selected = $$('.dropdown-option', wrapper).find(
      item => item.dataset.optionValue === select.value
    );

    (selected || $('.dropdown-option', wrapper))?.focus();
  }
}


function closeDropdown(wrapper, restoreFocus = false) {
  if (!wrapper) return;

  wrapper.classList.remove('is-open');

  const trigger = $('.dropdown-trigger', wrapper);

  trigger?.setAttribute('aria-expanded', 'false');

  if (restoreFocus) {
    trigger?.focus();
  }
}


function closeAllDropdowns() {
  $$('.dropdown.is-open').forEach(wrapper => {
    closeDropdown(wrapper);
  });
}


/* Select an option */

function chooseDropdownOption(select, value) {
  select.value = value;

  select.dispatchEvent(
    new Event('change', { bubbles: true })
  );

  closeDropdown(select.closest('.dropdown'), true);
}


/* ---------------------------------------
   DROPDOWN KEYBOARD SUPPORT
--------------------------------------- */

function handleDropdownKeyboard(event) {
  const trigger = event.target.closest?.('.dropdown-trigger');
  const option = event.target.closest?.('.dropdown-option');

  if (
    trigger &&
    ['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(event.key)
  ) {
    event.preventDefault();

    openDropdown(
      trigger.closest('.dropdown'),
      true
    );

    return;
  }

  if (option) {
    const wrapper = option.closest('.dropdown');
    const options = $$('.dropdown-option', wrapper);
    const index = options.indexOf(option);

    let nextIndex = index;

    if (event.key === 'ArrowDown') {
      nextIndex = Math.min(options.length - 1, index + 1);
    } else if (event.key === 'ArrowUp') {
      nextIndex = Math.max(0, index - 1);
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = options.length - 1;
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();

      const select = $('select', wrapper);

      chooseDropdownOption(
        select,
        option.dataset.optionValue
      );

      return;
    } else if (event.key === 'Escape') {
      event.preventDefault();
      closeDropdown(wrapper, true);
      return;
    } else {
      return;
    }

    event.preventDefault();
    options[nextIndex]?.focus();

  } else if (event.key === 'Escape') {
    const open = $('.dropdown.is-open');

    if (open) {
      event.preventDefault();
      closeDropdown(open, true);
    }
  }
}


/* ---------------------------------------
   DATE LABEL
--------------------------------------- */

function updateSelectedDateLabel() {
  const date = dateFromKey(selectedDate);

  $('#full-date').textContent = fmt(date, {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric'
  });

  $('#jump-today').classList.toggle(
    'is-current',
    selectedDate === todayKey()
  );
}


/* ---------------------------------------
   ADD / EDIT HABIT
--------------------------------------- */

function openHabit(habit = null) {
  editingId = habit?.id || null;

  $('#dialog-title').textContent =
    habit ? 'Edit habit' : 'Add a habit';

  $('#habit-name').value = habit?.name || '';

  $('#habit-category').value =
    habit?.category || 'Personal';

  syncCustomDropdown($('#habit-category'));

  $('#habit-weekly-goal').value = String(habit?.weeklyGoal || 0);
  syncCustomDropdown($('#habit-weekly-goal'));

  selectedDays = habit
    ? [...habit.days]
    : [0, 1, 2, 3, 4, 5, 6];

  $$('#day-picker button').forEach(button => {
    button.classList.toggle(
      'selected',
      selectedDays.includes(Number(button.dataset.day))
    );
  });

  $('#habit-dialog').showModal();

  setTimeout(() => {
    $('#habit-name').focus();
  }, 50);
}


function closeHabit() {
  if ($('#habit-dialog').open) {
    $('#habit-dialog').close();
  }
}


function saveHabit(event) {
  event.preventDefault();

  const name = $('#habit-name').value.trim();

  if (!name) {
    return notify('Enter a name for this habit.');
  }

  if (!selectedDays.length) {
    return notify('Choose at least one day.');
  }

  const weeklyGoal = Number($('#habit-weekly-goal').value || 0);

  if (weeklyGoal > selectedDays.length) {
    return notify('Weekly goal cannot exceed the number of scheduled days.');
  }

  const details = {
    name,
    category: $('#habit-category').value,
    days: [...selectedDays],
    weeklyGoal
  };

  if (editingId) {
    const habit = state.habits.find(
      item => item.id === editingId
    );

    if (!habit) {
      return notify('This habit no longer exists.');
    }

    Object.assign(habit, details);

  } else {
    state.habits.push({
      id: uid(),
      ...details,
      created: todayKey(),
      archived: false
    });
  }

  const wasEditing = Boolean(editingId);

  editingId = null;

  closeHabit();
  save();

  notify(
    wasEditing
      ? 'Habit updated.'
      : 'Habit added.'
  );
}


/* ---------------------------------------
   NAVIGATION
--------------------------------------- */

function showView(view) {
  ['today', 'habits', 'calendar', 'insights', 'space'].forEach(name => {
    $('#' + name + '-view').classList.toggle(
      'hidden',
      name !== view
    );
  });

  $$('.nav-link[data-view]').forEach(button => {
    button.classList.toggle(
      'active',
      button.dataset.view === view
    );
  });

  $('#profile-button').classList.toggle('active', view === 'space');

  $('#breadcrumb-current').textContent = {
    today: 'Overview',
    habits: 'All habits',
    calendar: 'Calendar',
    insights: 'Insights',
    space: 'Your space'
  }[view] || 'Overview';

  $('#sidebar').classList.remove('open');

  if (view === 'space') syncProfileForm();
  render();
}


/* ---------------------------------------
   MAIN RENDER
--------------------------------------- */

function render() {
  renderToday();
  renderWeek();
  renderWeeklyGoals();
  renderDailyNotes();
  renderCalendar();
  renderAll();
  renderInsights();
  renderProfile();
  updateHomeGreeting();
  icons();
}


/* ---------------------------------------
   TODAY VIEW
--------------------------------------- */

function renderToday() {
  const key = selectedDate;

  const list = scheduledHabits(key);

  const completed = list.filter(
    habit => isDone(habit.id, key)
  ).length;

  const percentage = list.length
    ? Math.round(completed / list.length * 100)
    : 0;

  $('#today-count').textContent = list.length;
  $('#progress-value').textContent = percentage + '%';

  $('#progress-fill').style.width = percentage + '%';

  const skipped = list.filter(habit => isSkipped(habit.id, key)).length;
  $('#progress-caption').textContent =
    `${completed} of ${list.length} completed${skipped ? ` · ${skipped} skipped` : ''}`;

  const streaks = activeHabits().map(currentStreak);

  $('#streak-value').textContent =
    streaks.length ? Math.max(...streaks) : 0;

  const host = $('#today-habits');

  host.replaceChildren();

  list.forEach(habit => {
    host.append(makeHabitRow(habit, key));
  });

  $('#empty-today').classList.toggle(
    'show',
    list.length === 0
  );

  host.style.display = list.length ? 'grid' : 'none';

  const isFuture = key > todayKey();

  $$('#today-habits .check-button').forEach(button => {
    button.disabled = isFuture;
  });
}


/* ---------------------------------------
   HABIT ROW
--------------------------------------- */

function makeHabitRow(habit, key, withActions = false) {
  const done = isDone(habit.id, key);
  const skipped = isSkipped(habit.id, key);

  const row = document.createElement('div');

  row.className =
    'habit-row' + (done ? ' is-done' : '') + (skipped ? ' is-skipped' : '');

  const check = document.createElement('button');

  check.className =
    'check-button' + (done ? ' done' : '');

  check.type = 'button';

  check.disabled =
    key > todayKey() ||
    (withActions && habit.archived);

  check.setAttribute(
    'aria-label',
    done ? 'Mark incomplete' : 'Mark complete'
  );

  check.innerHTML = '<i data-lucide="check"></i>';

  check.addEventListener('click', () => {
    setDone(
      habit.id,
      key,
      !isDone(habit.id, key)
    );
  });

  const meta = document.createElement('div');

  meta.className = 'habit-meta';

  const scheduleText =
    habit.days.length === 7
      ? 'Every day'
      : habit.days.length === 5 &&
        [1, 2, 3, 4, 5].every(day =>
          habit.days.includes(day)
        )
        ? 'Weekdays'
        : habit.days.length === 2 &&
          [0, 6].every(day =>
            habit.days.includes(day)
          )
          ? 'Weekends'
          : `${habit.days.length} days a week`;

  meta.innerHTML =
    `<div class="habit-name">${escapeHTML(habit.name)}</div>` +
    `<div class="habit-detail">${escapeHTML(habit.category)} · ${scheduleText}</div>`;

  row.append(check, meta);

  if (!withActions) {
    const skip = document.createElement('button');
    skip.type = 'button';
    skip.className = 'skip-button' + (skipped ? ' is-active' : '');
    // The same Skip control toggles the skipped state on and off.
    // This keeps the UI to two actions: complete and skip.
    skip.disabled = key > todayKey();
    skip.setAttribute(
      'aria-label',
      skipped ? 'Remove skip for this habit' : 'Skip this habit'
    );
    skip.setAttribute('aria-pressed', String(skipped));
    skip.innerHTML = skipped
      ? '<i data-lucide="pause"></i><span>Skipped</span>'
      : '<i data-lucide="pause"></i><span>Skip</span>';
    skip.addEventListener('click', () => {
      setSkipped(habit.id, key, !isSkipped(habit.id, key));
    });
    row.append(skip);
  }

  if (withActions) {
    const category = document.createElement('span');

    category.className = 'category-pill';
    category.textContent = habit.category;

    const actions = document.createElement('div');

    actions.className = 'row-actions';

    actions.append(
      actionButton(
        'pencil',
        'Edit habit',
        () => openHabit(habit)
      ),

      actionButton(
        habit.archived ? 'archive-restore' : 'archive',
        habit.archived ? 'Restore habit' : 'Archive habit',
        () => {
          habit.archived = !habit.archived;

          save();

          notify(
            habit.archived
              ? 'Habit archived.'
              : 'Habit restored.'
          );
        }
      ),

      actionButton(
        'trash-2',
        'Delete habit',
        () => {
          if (
            !confirm(`Delete “${habit.name}” and its history?`)
          ) {
            return;
          }

          state.habits = state.habits.filter(
            item => item.id !== habit.id
          );

          for (const keyName of Object.keys(state.checks)) {
            state.checks[keyName] = state.checks[keyName].filter(id => id !== habit.id);
            if (!state.checks[keyName].length) delete state.checks[keyName];
          }

          for (const keyName of Object.keys(state.skips || {})) {
            state.skips[keyName] = state.skips[keyName].filter(id => id !== habit.id);
            if (!state.skips[keyName].length) delete state.skips[keyName];
          }

          save();

          notify('Habit deleted.');
        }
      )
    );

    row.append(category, actions);

  } else {
    const trailing = document.createElement('span');

    trailing.className = 'habit-trailing';

    trailing.innerHTML =
      `<i data-lucide="flame"></i>${currentStreak(habit)}d`;

    row.append(trailing);
  }

  return row;
}


/* ---------------------------------------
   ACTION BUTTON
--------------------------------------- */

function actionButton(icon, label, handler) {
  const button = document.createElement('button');

  button.className = 'mini-action';
  button.type = 'button';
  button.title = label;

  button.setAttribute('aria-label', label);

  button.innerHTML =
    `<i data-lucide="${icon}"></i>`;

  button.addEventListener('click', handler);

  return button;
}


/* ---------------------------------------
   WEEKLY CHART
--------------------------------------- */

function renderWeek() {
  const keys = weekKeys();

  const counts = keys.map(key =>
    checkins(key).length
  );

  const max = Math.max(1, ...counts);

  const chart = $('#week-chart');

  chart.replaceChildren();

  keys.forEach((key, index) => {
    const date = dateFromKey(key);
    const item = document.createElement('div');
    item.className = 'chart-day';
    const barHeight = Math.max(3, counts[index] / max * 100);

    item.innerHTML =
      `<div class="bar-area">` +
      `<span class="bar-count" style="bottom:calc(${barHeight}% + 5px)">${counts[index] || ''}</span>` +
      `<div class="bar ${key === todayKey() ? 'today' : ''}" style="height:${barHeight}%"></div>` +
      `</div>` +
      `<span class="day-label ${key === todayKey() ? 'today' : ''}">${fmt(date, { weekday: 'short' }).slice(0, 2)}</span>`;

    chart.append(item);
  });

  const total = counts.reduce((sum, value) => sum + value, 0);
  $('#week-value').textContent = total;
  $('#week-total').textContent = `${total} check-ins`;
}


/* ---------------------------------------
   WEEKLY GOALS
--------------------------------------- */

function renderWeeklyGoals() {
  const host = $('#weekly-goals-list');
  const goals = activeHabits().filter(habit => Number(habit.weeklyGoal) > 0);
  const keys = weekKeys();
  host.replaceChildren();

  goals.forEach(habit => {
    const completed = weeklyCompletionCount(habit, keys);
    const goal = Number(habit.weeklyGoal);
    const percentage = Math.min(100, Math.round(completed / goal * 100));
    const row = document.createElement('div');
    row.className = 'weekly-goal-item';
    row.innerHTML =
      `<div class="weekly-goal-top">` +
      `<strong>${escapeHTML(habit.name)}</strong>` +
      `<span class="weekly-goal-count">${completed} / ${goal} ${goal === 1 ? 'time' : 'times'}</span>` +
      `</div>` +
      `<div class="weekly-goal-track"><span style="width:${percentage}%"></span></div>` +
      `<div class="weekly-goal-bottom">` +
      `<span>${escapeHTML(habit.category)}</span>` +
      (completed >= goal
        ? '<span class="weekly-goal-complete"><i data-lucide="check-circle-2"></i>Goal completed</span>'
        : `<span>${Math.max(0, goal - completed)} to go</span>`) +
      `</div>`;
    host.append(row);
  });

  $('#empty-weekly-goals').classList.toggle('show', goals.length === 0);
}


/* ---------------------------------------
   DAILY NOTES
--------------------------------------- */

function updateDailyNoteCount() {
  const value = $('#daily-note-input').value;
  const length = value.length;
  $('#daily-note-count').textContent = `${length} / 500`;
  noteDirty = value.trim() !== (state.notes?.[selectedDate] || '');
  $('#save-daily-note').disabled = !noteDirty;
  $('#clear-daily-note').disabled = !state.notes?.[selectedDate] && !value.trim();
}


function renderDailyNotes() {
  const note = state.notes?.[selectedDate] || '';
  if (noteEditorDate !== selectedDate) {
    noteEditorDate = selectedDate;
    noteDirty = false;
  }
  if (!noteDirty) $('#daily-note-input').value = note;

  const date = dateFromKey(selectedDate);
  $('#daily-note-date').textContent = date
    ? fmt(date, { weekday: 'long', month: 'short', day: 'numeric' })
    : 'A thought about your day.';
  updateDailyNoteCount();
  $('#clear-daily-note').disabled = !note && !$('#daily-note-input').value.trim();
  $('#save-daily-note').disabled = $('#daily-note-input').value.trim() === note;
}


function saveDailyNote() {
  const note = $('#daily-note-input').value.trim().slice(0, 500);
  if (!state.notes) state.notes = {};

  if (note) state.notes[selectedDate] = note;
  else delete state.notes[selectedDate];
  noteDirty = false;
  noteEditorDate = selectedDate;

  save();
  notify(note ? 'Daily note saved.' : 'Daily note removed.');
}


function clearDailyNote() {
  const hadSavedNote = Boolean(state.notes?.[selectedDate]);
  if (hadSavedNote) {
    delete state.notes[selectedDate];
    noteDirty = false;
    noteEditorDate = selectedDate;
    save();
  } else {
    $('#daily-note-input').value = '';
    noteDirty = false;
    updateDailyNoteCount();
  }
  notify('Daily note cleared.');
}


/* ---------------------------------------
   CALENDAR
--------------------------------------- */

function renderCalendar() {
  const year = calendarMonth.getFullYear();
  const month = calendarMonth.getMonth();
  const firstDay = new Date(year, month, 1, 12);
  const gridStart = addDays(firstDay, -firstDay.getDay());
  const currentMonth = new Date(new Date().getFullYear(), new Date().getMonth(), 1, 12);
  const nextMonth = new Date(year, month + 1, 1, 12);

  $('#calendar-month-label').textContent = fmt(firstDay, { month: 'long', year: 'numeric' });
  $('#calendar-next').disabled = nextMonth > currentMonth;
  $('#calendar-today').classList.toggle('is-current', selectedDate === todayKey());

  const grid = $('#calendar-grid');
  grid.replaceChildren();

  for (let index = 0; index < 42; index += 1) {
    const date = addDays(gridStart, index);
    const key = dateKey(date);
    const summary = dateSummary(key);
    const inMonth = date.getMonth() === month;
    const future = key > todayKey();
    const noteExists = Boolean(state.notes?.[key]);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = [
      'calendar-day',
      inMonth ? '' : 'is-outside',
      key === todayKey() ? 'is-today' : '',
      key === selectedDate ? 'is-selected' : '',
      `status-${summary.status}`,
      noteExists ? 'has-note' : ''
    ].filter(Boolean).join(' ');
    button.disabled = future;
    button.dataset.date = key;
    button.setAttribute('aria-label', `${fmt(date, { month: 'long', day: 'numeric', year: 'numeric' })}, ${summary.status}${noteExists ? ', has a note' : ''}`);
    button.innerHTML = `<span class="calendar-day-number">${date.getDate()}</span><span class="calendar-day-mark" aria-hidden="true"></span>${noteExists ? '<span class="calendar-note-mark" aria-hidden="true"></span>' : ''}`;
    button.addEventListener('click', () => {
      if (!setSelectedDate(key)) return;
      if (!inMonth) calendarMonth = new Date(date.getFullYear(), date.getMonth(), 1, 12);
      render();
    });
    grid.append(button);
  }

  renderCalendarDayDetails();
}


function renderCalendarDayDetails() {
  const date = dateFromKey(selectedDate);
  const summary = dateSummary(selectedDate);
  $('#calendar-selected-title').textContent = date
    ? fmt(date, { weekday: 'long', month: 'long', day: 'numeric' })
    : 'Selected day';
  $('#calendar-selected-summary').textContent = summary.habits.length
    ? `${summary.completed} completed · ${summary.skipped} skipped · ${summary.pending} pending`
    : 'No active habits scheduled for this date.';
  $('#calendar-open-day').disabled = false;

  const host = $('#calendar-day-habits');
  host.replaceChildren();

  if (!summary.habits.length) {
    const empty = document.createElement('p');
    empty.className = 'calendar-empty';
    empty.textContent = 'Nothing scheduled for this day.';
    host.append(empty);
  } else {
    summary.habits.forEach(habit => {
      const done = isDone(habit.id, selectedDate);
      const skipped = isSkipped(habit.id, selectedDate);
      const row = document.createElement('div');
      row.className = 'calendar-habit-row';
      const status = done ? 'Completed' : skipped ? 'Skipped' : 'Pending';
      row.innerHTML = `<span class="calendar-habit-name">${escapeHTML(habit.name)}</span><span class="calendar-status status-${done ? 'complete' : skipped ? 'rest' : 'pending'}">${status}</span>`;
      host.append(row);
    });
  }

  const noteHost = $('#calendar-day-note');
  const note = state.notes?.[selectedDate] || '';
  noteHost.classList.toggle('hidden', !note);
  noteHost.textContent = note ? `Daily note: ${note}` : '';
}


/* ---------------------------------------
   ALL HABITS VIEW
--------------------------------------- */

function renderAll() {
  const search = $('#habit-search').value
    .trim()
    .toLowerCase();

  const filter = $('#habit-filter').value;

  const list = state.habits.filter(habit => {
    const matchesFilter =
      filter === 'all' ||
      (filter === 'archived'
        ? habit.archived
        : !habit.archived);

    return (
      matchesFilter &&
      habit.name.toLowerCase().includes(search)
    );
  });

  const host = $('#all-habits');

  host.replaceChildren();

  list.forEach(habit => {
    const row = makeHabitRow(
      habit,
      selectedDate,
      true
    );

    if (habit.archived) {
      row.style.opacity = '.65';
    }

    host.append(row);
  });

  $('#empty-all').classList.toggle(
    'show',
    list.length === 0
  );

  host.style.display = list.length ? 'grid' : 'none';
}


/* ---------------------------------------
   INSIGHTS
--------------------------------------- */

function renderInsights() {
  const active = activeHabits();

  const totalCheckins = Object.values(state.checks)
    .reduce((sum, ids) => sum + ids.length, 0);

  $('#total-checkins').textContent = totalCheckins;

  $('#active-count').textContent = active.length;

  $('#current-streak').textContent = active.length
    ? Math.max(0, ...active.map(currentStreak))
    : 0;

  $('#best-streak').textContent =
    state.habits.length
      ? Math.max(0, ...state.habits.map(longestStreak))
      : 0;

  const host = $('#performance-list');

  host.replaceChildren();

  for (const habit of active) {
    const start = addDays(new Date(), -29);
    const today = dateFromKey(todayKey());

    let due = 0;
    let done = 0;

    for (
      let cursor = start;
      cursor <= today;
      cursor = addDays(cursor, 1)
    ) {
      const key = dateKey(cursor);

      if (
        key >= habit.created &&
        isScheduled(habit, key) &&
        !isSkipped(habit.id, key)
      ) {
        due += 1;

        if (isDone(habit.id, key)) {
          done += 1;
        }
      }
    }

    const percentage = due
      ? Math.round(done / due * 100)
      : 0;

    const row = document.createElement('div');

    row.className = 'performance-row';

    row.innerHTML =
      `<span class="performance-name">${escapeHTML(habit.name)}</span>` +
      `<div class="performance-track">` +
      `<span style="width:${percentage}%"></span>` +
      `</div>` +
      `<span class="performance-percent">${percentage}%</span>`;

    host.append(row);
  }

  $('#empty-insights').classList.toggle(
    'show',
    active.length === 0
  );
}


/* ---------------------------------------
   DATA BACKUP - EXPORT
--------------------------------------- */

function exportData() {
  const payload = {
    ...state,
    exportedAt: new Date().toISOString(),
    app: 'Daymark'
  };

  const blob = new Blob(
    [JSON.stringify(payload, null, 2)],
    { type: 'application/json' }
  );

  const url = URL.createObjectURL(blob);

  const link = document.createElement('a');

  link.href = url;

  link.download =
    `daymark-backup-${todayKey()}.json`;

  document.body.append(link);

  link.click();

  link.remove();

  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 1500);

  notify('Backup exported.');
}


/* ---------------------------------------
   DATA BACKUP - IMPORT
--------------------------------------- */

function importData(event) {
  const file = event.target.files?.[0];

  if (!file) return;

  const reader = new FileReader();

  reader.onload = () => {
    try {
      const imported = normalizeState(
        JSON.parse(String(reader.result))
      );

      if (
        !confirm(
          'Replace current data with this backup?'
        )
      ) {
        return;
      }

      state = imported;
      noteDirty = false;
      noteEditorDate = selectedDate;

      save();

      $('#backup-dialog').close();

      notify('Backup restored.');

    } catch (error) {
      console.error('Daymark import failed:', error);

      notify(
        error.message === 'Invalid Daymark backup format.'
          ? error.message
          : 'That file is not a valid Daymark backup.'
      );

    } finally {
      event.target.value = '';
    }
  };

  reader.onerror = () => {
    notify('Could not read that file.');
    event.target.value = '';
  };

  reader.readAsText(file);
}


/* ---------------------------------------
   NOTIFICATION
--------------------------------------- */

function notify(message) {
  const toast = $('#toast');

  toast.textContent = message;

  toast.classList.add('show');

  clearTimeout(toastTimer);

  toastTimer = setTimeout(() => {
    toast.classList.remove('show');
  }, 2600);
}


/* ---------------------------------------
   START APP
--------------------------------------- */

init();
