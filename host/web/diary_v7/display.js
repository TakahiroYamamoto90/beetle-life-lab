// 観察日記 v4-v7: display names of the cases for keepers (brief 4). The key is the case id of the
// records; the id stays visible as the select's tooltip, so a hidden evaluation name never makes a
// case ambiguous. Empty = show the id (the 観察ノート name is not shown on this page).
// Example: export const CASE_LABEL = {'box-04': 'ケース 04'};
export const CASE_LABEL = {};

// v7 (brief 5.1): the highlight photo of a day, when the URL gives no focus. Key 'case/YYYY-MM-DD', value a photo id
// of that day; an id not found falls back to the usual choice. Chosen by a person after looking at the photos;
// it changes only which photo is shown first, never a count or a judgement.
// Example: export const HIGHLIGHT = {'box-04/2026-11-24': 'obs-24f79b52045089ea7f8d1f81890148e6-37'};
export const HIGHLIGHT = {};
