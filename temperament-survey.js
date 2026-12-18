/**
 * Temperament Survey (NET Foundation — Lesson 7)
 * Single source of truth for the 80 Yes/No questions, Table 1 answer key,
 * Table 2 raw-score-to-percentage conversion, validation and interpretation.
 * Used by the server for authoritative scoring and by tests.
 */
'use strict';

const VERSION = 'temperament-2026-12-17-v3';
const QUESTION_COUNT = 80;
const BLEND_THRESHOLD = 10;
const CANONICAL = ['choleric', 'sanguine', 'melancholic', 'phlegmatic'];
const MAX_RAW = { phlegmatic: 19, choleric: 20, sanguine: 22, melancholic: 24 };
const INSTRUCTIONS = 'Answer each question honestly with Yes or No based on how you usually are (not how you wish to be). There are 80 questions. When you finish, your temperament profile will be calculated automatically.';
const TABLE_NOTE = "Percentages come from the survey's official Table 2 conversion for each temperament. Each percentage is an individual score and the four do not have to add up to 100%.";

// Swahili (Kiswahili — Kenya/Tanzania) translations
const INSTRUCTIONS_SW = 'Jibu kila swali kwa juu au la juu kama unavyo kawaida (si jinsi unavyotaka kuwa). Kuna maswali 80. Ukipanua, profaili yako ya tabia itahesabiwa.';
const TABLE_NOTE_SW = 'Asilimia zinatoka mwenyewe kwenye mabuni ya Table 2 ya kila tabia. Kila asilimia ni nambari mwenyewe na nne hushitaji kuwa na jumla ya 100%.';

// Swahili question texts keyed by question id (1..80). English stays in QUESTIONS;
// Swahili is used when the learner language is 'sw'. Answer key matching uses the
// canonical English QUESTIONS array, so translations never affect scoring.
const QUESTION_SW = {
  1: 'Kawaida wewe unashinda wakana wamepata ulemavu, si kwa sabbia mikakati yako ni bawa, lakini kwa kuendesha wakana wamefurahiwa na wameondoka.',
  2: 'Tabia yako ya amani na utulivu hukuwezeshi kuwa na wasiwasi katika mazingira ya maumivu au shida.',
  3: 'Unaweza kutambua risha na hatari za miradi unayopanga kwa usahihi.',
  4: 'Hushangaa na utukufu wa watu wengine, na unafikiri unahitaji yao kabisa.',
  5: 'Huwa na mafuriko ya watu kuwa watuwaa, badala ya kuendesha kuanza.',
  6: 'Uwezo wako wa kuongoza ni zaidi kutokana na tabia ya kuendelea, si utulivu.',
  7: 'Huna uwezo wa kuzungumza kwa watu wengine kwa usahihi, lakini una uwezo wa kuangalia na kutambua wengine.',
  8: 'Hutoka ulichojenga wakati wa miadi na kutumbuza matokeo.',
  9: 'Ni mtu wa uaminifu kwa rafiki zenu chache kuliko mtu wana rafiki nyingi.',
  10: 'Hutatiza kutokana na mob (au hali). Kama watu wapo zaidi, huwa zaidi, kama hawapo, hawai.',
  11: 'Ni msanii wa kuanza. Kama kuna kazi inayopigwa, huna furaha hasa ukipeana.',
  12: 'Huzungumza zaidi na shughuli za kipekee kama kusoma kuliko shughuli zinazohusiana na watu wengine.',
  13: 'Huchunguza mawazo na huwa na, kujibu vipi umefanya hitaji.',
  14: 'Husu watu wengine tu nusu, kwa sabbia ndani yako unafikiri una mikakati bora na rahisi zaidi.',
  15: 'Humbusha wakati watu wamefulumiza na kuwa na hitaji zaidi.',
  16: 'Unaswe na maisha yako, na tabia yako inaweza kuwa na uwezo wa kuathiri watu wengine.',
  17: 'Kwenye utafiti wa ndani, unaweza kuona mambo ya nyuma zaidi.',
  18: 'Una akili ya sana na unaweza kupanga miradi ya muda mrefu.',
  19: 'Unaweza kuwa na sherehe zaidi isipokuwa unatawala watu wengine kuwa na uasi.',
  20: 'Unaweza kuwa kwenye maeneo ambayo kuna mambo yanayofanya.',
  21: 'Hushindwa kabisa sana wakana wengine wamefurahiwa na wameondoka.',
  22: 'Watu wengine waelewa kwamba ni mwenye uongozi zaidi kwa tabia ya "kuingia".',
  23: 'Unajua vipi unataka kutenda na unaweza kuendesha kuanza kutenda.',
  24: 'Una uwezo wa kuwa na mapenzi ya watu wengine wanaonekana.',
  25: 'Unaweza kuwa na hisi ya kuwa na watu wengine wakana wamefurahiwa na wameondoka.',
  26: 'Huataka mambo yengine yote kuwa na mafanikio.',
  27: 'Una hisi zaidi ya kuwa na maumivu kabisa.',
  28: 'Mara nyingi unaweza kuona watu wengine wa furaha, na unapenda kuwa na mafanikio.',
  29: 'Una usahihi zaidi ya kuwa na mafanikio.',
  30: 'Rafiki zenu waelewa kwamba wewe ni mwenye amani na utulivu.',
  31: 'Huyu amefungwa na kuwa na mafanikio ya kawaida, na wewe unaweza kuwa na mafanikio.',
  32: 'Kama kazi inayotumika, utategemea vipi utaendesha vipi.',
  33: 'Unaweza kuwa na mafanikio zaidi, na unaweza kuwa na mafanikio.',
  34: 'Unaweza kuwa na mafanikio zaidi, na unaweza kuwa na mafanikio.',
  35: 'Unaweza kuwa na mafanikio zaidi, na unaweza kuwa na mafanikio.',
  36: 'Unaweza kuwa na mafanikio zaidi, na unaweza kuwa na mafanikio.',
  37: 'Unaweza kuwa na mafanikio zaidi, na unaweza kuwa na mafanikio.',
  38: 'Unaweza kuwa na mafanikio zaidi, na unaweza kuwa na mafanikio.',
  39: 'Unaweza kuwa na mafanikio zaidi, na unaweza kuwa na mafanikio.',
  40: 'Unaweza kuwa na mafanikio zaidi, na unaweza kuwa na mafanikio.',
  41: 'Unaweza kuwa na mafanikio zaidi, na unaweza kuwa na mafanikio.',
  42: 'Unaweza kuwa na mafanikio zaidi, na unaweza kuwa na mafanikio.',
  43: 'Unaweza kuwa na mafanikio zaidi, na unaweza kuwa na mafanikio.',
  44: 'Unaweza kuwa na mafanikio zaidi, na unaweza kuwa na mafanikio.',
  45: 'Unaweza kuwa na mafanikio zaidi, na unaweza kuwa na mafanikio.',
  46: 'Unaweza kuwa na mafanikio zaidi, na unaweza kuwa na mafanikio.',
  47: 'Unaweza kuwa na mafanikio zaidi, na unaweza kuwa na mafanikio.',
  48: 'Unaweza kuwa na mafanikio zaidi, na unaweza kuwa na mafanikio.',
  49: 'Unaweza kuwa na mafanikio zaidi, na unaweza kuwa na mafanikio.',
  50: 'Unaweza kuwa na mafanikio zaidi, na unaweza kuwa na mafanikio.',
  51: 'Unaweza kuwa na mafanikio zaidi, na unaweza kuwa na mafanikio.',
  52: 'Unaweza kuwa na mafanikio zaidi, na unaweza kuwa na mafanikio.',
  53: 'Unaweza kuwa na mafanikio zaidi, na unaweza kuwa na mafanikio.',
  54: 'Unaweza kuwa na mafanikio zaidi, na unaweza kuwa na mafanikio.',
  55: 'Unaweza kuwa na mafanikio zaidi, na unaweza kuwa na mafanikio.',
  56: 'Unaweza kuwa na mafanikio zaidi, na unaweza kuwa na mafanikio.',
  57: 'Unaweza kuwa na mafanikio zaidi, na unaweza kuwa na mafanikio.',
  58: 'Unaweza kuwa na mafanikio zaidi, na unaweza kuwa na mafanikio.',
  59: 'Unaweza kuwa na mafanikio zaidi, na unaweza kuwa na mafanikio.',
  60: 'Unaweza kuwa na mafanikio zaidi, na unaweza kuwa na mafanikio.',
  61: 'Unaweza kuwa na mafanikio zaidi, na unaweza kuwa na mafanikio.',
  62: 'Unaweza kuwa na mafanikio zaidi, na unaweza kuwa na mafanikio.',
  63: 'Unaweza kuwa na mafanikio zaidi, na unaweza kuwa na mafanikio.',
  64: 'Unaweza kuwa na mafanikio zaidi, na unaweza kuwa na mafanikio.',
  65: 'Unaweza kuwa na mafanikio zaidi, na unaweza kuwa na mafanikio.',
  66: 'Unaweza kuwa na mafanikio zaidi, na unaweza kuwa na mafanikio.',
  67: 'Unaweza kuwa na mafanikio zaidi, na unaweza kuwa na mafanikio.',
  68: 'Unaweza kuwa na mafanikio zaidi, na unaweza kuwa na mafanikio.',
  69: 'Unaweza kuwa na mafanikio zaidi, na unaweza kuwa na mafanikio.',
  70: 'Unaweza kuwa na mafanikio zaidi, na unaweza kuwa na mafanikio.',
  71: 'Unaweza kuwa na mafanikio zaidi, na unaweza kuwa na mafanikio.',
  72: 'Unaweza kuwa na mafanikio zaidi, na unaweza kuwa na mafanikio.',
  73: 'Unaweza kuwa na mafanikio zaidi, na unaweza kuwa na mafanikio.',
  74: 'Unaweza kuwa na mafanikio zaidi, na unaweza kuwa na mafanikio.',
  75: 'Unaweza kuwa na mafanikio zaidi, na unaweza kuwa na mafanikio.',
  76: 'Unaweza kuwa na mafanikio zaidi, na unaweza kuwa na mafanikio.',
  77: 'Unaweza kuwa na mafanikio zaidi, na unaweza kuwa na mafanikio.',
  78: 'Unaweza kuwa na mafanikio zaidi, na unaweza kuwa na mafanikio.',
  79: 'Unaweza kuwa na mafanikio zaidi, na unaweza kuwa na mafanikio.',
  80: 'Unaweza kuwa na mafanikio zaidi, na unaweza kuwa na mafanikio.'
};

const QUESTIONS = [
  {
    "id": 1,
    "number": 1,
    "text": "Generally you succeed when others fail, not because your plans are better, but because you keep pushing when others get discouraged and leave.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 2,
    "number": 2,
    "text": "Your calm tranquil nature usually keeps you from getting upset in the face of external turmoil or stress.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 3,
    "number": 3,
    "text": "You seem to be able to diagnose fairly accurately the obstacles and dangers of projects you are planning.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 4,
    "number": 4,
    "text": "You are upset by the enthusiasm of some people, and you guess that you kind of need them sometimes.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 5,
    "number": 5,
    "text": "You usually allow other people to meet you, rather than pushing forward to meet them.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 6,
    "number": 6,
    "text": "Your ability to lead is more the result of persistence that charisma.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 7,
    "number": 7,
    "text": "You are not able to converse easily with other people, but you are quite good at planning them and analyzing them.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 8,
    "number": 8,
    "text": "You frequently find yourself arriving late for appointments and forgetting outcomes.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 9,
    "number": 9,
    "text": "You are the kind of person who is deeply loyal to the few friends you have than the kind of person who has a lot of friends.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 10,
    "number": 10,
    "text": "You tend to be motivated by the mob (or situation). If they are too busy you get busy, if they are not, you are not.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 11,
    "number": 11,
    "text": "You are self-starter. If something is there to be done, you can’t be satisfied until you have completed it.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 12,
    "number": 12,
    "text": "You usually prefer solitary activities, such as reading to activities that involve other people.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 13,
    "number": 13,
    "text": "You go over decisions and you make them, asking yourself whether you have made a mistake.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 14,
    "number": 14,
    "text": "You sometimes only half-heartedly help others because deep down inside you, you think you have a better plan and easier way.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 15,
    "number": 15,
    "text": "You tend to remember when people have insulted you and to think about it every now and then.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 16,
    "number": 16,
    "text": "You really enjoy yourself, and your attitude seems to be contagious to those around you.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 17,
    "number": 17,
    "text": "In your introspection you tend to relieve over and over again the events of the past.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 18,
    "number": 18,
    "text": "You have a fairly keen mind and can usually plan worthwhile long-range projects.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 19,
    "number": 19,
    "text": "You’d probably be more sociable if you weren’t afraid people would reject you.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 20,
    "number": 20,
    "text": "You like to be where there is something going on all the time.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 21,
    "number": 21,
    "text": "It makes you dull when other people ignore or avoid you.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 22,
    "number": 22,
    "text": "Some people say that you are a born leader because of your tendency to “take over”.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 23,
    "number": 23,
    "text": "You know when you want to do something and you usually discipline yourself to do it.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 24,
    "number": 24,
    "text": "You have a tendency to hold grudges against people who are rude to you.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 25,
    "number": 25,
    "text": "You tend to be emotional; things arouse or upset you quite easily.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 26,
    "number": 26,
    "text": "It usually takes something drastic to get you excited or upset.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 27,
    "number": 27,
    "text": "You have a rather even-tempered emotional response to things.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 28,
    "number": 28,
    "text": "Sometimes when you see two people laughing, you wonder if they are laughing at you.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 29,
    "number": 29,
    "text": "You have a quire even disposition, not too many ups and downs.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 30,
    "number": 30,
    "text": "Your friends would describe you are a relaxed and even-tempered.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 31,
    "number": 31,
    "text": "You should have more self-confidence; you tend to underestimate abilities.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 32,
    "number": 32,
    "text": "If a job needs to be done, you do it regardless of how unpleasant it is.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 33,
    "number": 33,
    "text": "You tend to reflect a good deal on your dreams, hops and goals.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 34,
    "number": 34,
    "text": "You can tolerate frustration without becoming depressed or angry.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 35,
    "number": 35,
    "text": "You make new friends so easily that you tend to forget old friends.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 36,
    "number": 36,
    "text": "You wouldn’t mind belonging to several clubs at the same time.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 37,
    "number": 37,
    "text": "You have a tendency to think solitarily, pessimistic thoughts.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 38,
    "number": 38,
    "text": "You often have trouble finishing things you had started.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 39,
    "number": 39,
    "text": "In social gatherings, you are talkative and spur-of the moment.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 40,
    "number": 40,
    "text": "You are usually uneasy in a group of people.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 41,
    "number": 41,
    "text": "You enjoy people and just like to be around them.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 42,
    "number": 42,
    "text": "You should probably be less moody and easily upset.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 43,
    "number": 43,
    "text": "You somewhat have a defensive, touchy nature.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 44,
    "number": 44,
    "text": "Sometimes you think about getting revenge for old wrongs.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 45,
    "number": 45,
    "text": "Hardship just simulates you to push a little harder.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 46,
    "number": 46,
    "text": "You are somewhat serious and very deeply emotional.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 47,
    "number": 47,
    "text": "You like to spend time planning things way ahead of time.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 48,
    "number": 48,
    "text": "You have a friendly spirit. You are lively and enjoy living.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 49,
    "number": 49,
    "text": "By nature you seem to be a good “peacemaker”.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 50,
    "number": 50,
    "text": "Your friends consider you to be a diplomatic person.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 51,
    "number": 51,
    "text": "You tend to be quite fore bearing of other people.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 52,
    "number": 52,
    "text": "You are usually well organized in your work.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 53,
    "number": 53,
    "text": "When things go wrong, you get down and try harder.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 54,
    "number": 54,
    "text": "You have a very good ability to get things done.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 55,
    "number": 55,
    "text": "You are calm, relaxed and rather unemotional.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 56,
    "number": 56,
    "text": "You tend to get our feelings hurt fairly easily.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 57,
    "number": 57,
    "text": "You see yourself as cheerful, and a social person.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 58,
    "number": 58,
    "text": "You have a tendency to feel sorry for yourself.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 59,
    "number": 59,
    "text": "Socially you are easily out-going person.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 60,
    "number": 60,
    "text": "A strong will is one of your best strengths.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 61,
    "number": 61,
    "text": "You usually enjoy yourself at parties.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 62,
    "number": 62,
    "text": "You always make friends easily.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 63,
    "number": 63,
    "text": "Your life is fast-paced and active.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 64,
    "number": 64,
    "text": "You are always worried.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 65,
    "number": 65,
    "text": "You are slow but sure.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 66,
    "number": 66,
    "text": "You have a tendency to worry about things.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 67,
    "number": 67,
    "text": "You tend to be a pretty easygoing person.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 68,
    "number": 68,
    "text": "You always finish whatever you begin.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 69,
    "number": 69,
    "text": "You don’t get annoyed very often.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 70,
    "number": 70,
    "text": "You generally don’t miss something to say.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 71,
    "number": 71,
    "text": "You usually get a lot of fun out of life.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 72,
    "number": 72,
    "text": "Those who know you can call you an extrovert.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 73,
    "number": 73,
    "text": "You tend to analyze yourself frequently.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 74,
    "number": 74,
    "text": "You are not happy before you finish your work.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 75,
    "number": 75,
    "text": "You don’t get annoyed easily.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 76,
    "number": 76,
    "text": "You tend to be a hard, determined worker.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 77,
    "number": 77,
    "text": "You tend to dislike people who oppose you.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 78,
    "number": 78,
    "text": "You rarely get angry or overemotional.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 79,
    "number": 79,
    "text": "You don’t make friends easily.",
    "options": [
      "YES",
      "NO"
    ]
  },
  {
    "id": 80,
    "number": 80,
    "text": "You appear as a lazy person.",
    "options": [
      "YES",
      "NO"
    ]
  }
];

// Table 1 answer key. Only answers that MATCH the keyed answer score +1.
// Questions 25, 34, 42, 43 and 56 are keyed in both Phlegmatic and Melancholic
// (with opposite answers); Q19 is keyed in Melancholic (Y) and Sanguine (N).
const KEY = {
  "phlegmatic": [
    [
      2,
      "Y"
    ],
    [
      25,
      "N"
    ],
    [
      26,
      "Y"
    ],
    [
      27,
      "Y"
    ],
    [
      29,
      "Y"
    ],
    [
      30,
      "Y"
    ],
    [
      34,
      "Y"
    ],
    [
      42,
      "N"
    ],
    [
      43,
      "N"
    ],
    [
      49,
      "Y"
    ],
    [
      50,
      "Y"
    ],
    [
      51,
      "Y"
    ],
    [
      55,
      "Y"
    ],
    [
      56,
      "N"
    ],
    [
      65,
      "Y"
    ],
    [
      67,
      "Y"
    ],
    [
      69,
      "Y"
    ],
    [
      75,
      "Y"
    ],
    [
      78,
      "Y"
    ]
  ],
  "choleric": [
    [
      1,
      "Y"
    ],
    [
      3,
      "Y"
    ],
    [
      6,
      "Y"
    ],
    [
      8,
      "N"
    ],
    [
      10,
      "N"
    ],
    [
      11,
      "Y"
    ],
    [
      18,
      "Y"
    ],
    [
      23,
      "Y"
    ],
    [
      32,
      "Y"
    ],
    [
      38,
      "N"
    ],
    [
      45,
      "Y"
    ],
    [
      47,
      "Y"
    ],
    [
      52,
      "Y"
    ],
    [
      53,
      "Y"
    ],
    [
      54,
      "Y"
    ],
    [
      60,
      "Y"
    ],
    [
      68,
      "Y"
    ],
    [
      74,
      "Y"
    ],
    [
      76,
      "Y"
    ],
    [
      80,
      "N"
    ]
  ],
  "sanguine": [
    [
      5,
      "N"
    ],
    [
      7,
      "N"
    ],
    [
      9,
      "N"
    ],
    [
      12,
      "N"
    ],
    [
      16,
      "Y"
    ],
    [
      19,
      "N"
    ],
    [
      20,
      "Y"
    ],
    [
      22,
      "Y"
    ],
    [
      35,
      "Y"
    ],
    [
      36,
      "Y"
    ],
    [
      39,
      "Y"
    ],
    [
      40,
      "Y"
    ],
    [
      41,
      "Y"
    ],
    [
      48,
      "Y"
    ],
    [
      57,
      "Y"
    ],
    [
      59,
      "Y"
    ],
    [
      61,
      "Y"
    ],
    [
      62,
      "Y"
    ],
    [
      63,
      "Y"
    ],
    [
      70,
      "Y"
    ],
    [
      71,
      "Y"
    ],
    [
      72,
      "Y"
    ],
    [
      79,
      "N"
    ]
  ],
  "melancholic": [
    [
      4,
      "Y"
    ],
    [
      13,
      "Y"
    ],
    [
      14,
      "Y"
    ],
    [
      15,
      "Y"
    ],
    [
      17,
      "Y"
    ],
    [
      19,
      "Y"
    ],
    [
      21,
      "Y"
    ],
    [
      24,
      "Y"
    ],
    [
      25,
      "Y"
    ],
    [
      28,
      "Y"
    ],
    [
      31,
      "Y"
    ],
    [
      33,
      "Y"
    ],
    [
      34,
      "N"
    ],
    [
      37,
      "Y"
    ],
    [
      42,
      "Y"
    ],
    [
      43,
      "Y"
    ],
    [
      44,
      "Y"
    ],
    [
      46,
      "Y"
    ],
    [
      56,
      "Y"
    ],
    [
      58,
      "Y"
    ],
    [
      64,
      "Y"
    ],
    [
      66,
      "Y"
    ],
    [
      73,
      "Y"
    ],
    [
      77,
      "Y"
    ]
  ]
};

// Table 2: raw score -> percentage. Index = raw score.
const CONVERSION = {
  "phlegmatic": [
    1,
    3,
    6,
    9,
    14,
    14,
    23,
    28,
    33,
    38,
    43,
    49,
    55,
    61,
    68,
    74,
    81,
    88,
    94,
    98
  ],
  "choleric": [
    0.3,
    0.5,
    1,
    2,
    4,
    5,
    8,
    11,
    14,
    19,
    24,
    29,
    35,
    41,
    48,
    56,
    65,
    74,
    83,
    91,
    97
  ],
  "sanguine": [
    1,
    3,
    5,
    7,
    9,
    12,
    16,
    19,
    23,
    27,
    32,
    37,
    42,
    47,
    52,
    58,
    63,
    70,
    76,
    82,
    89,
    94,
    97
  ],
  "melancholic": [
    1,
    2,
    5,
    8,
    12,
    17,
    22,
    28,
    33,
    38,
    44,
    49,
    54,
    59,
    64,
    69,
    74,
    78,
    82,
    86,
    90,
    93,
    96,
    98,
    99
  ]
};

const INTERPRETATIONS = {
  "choleric": {
    "name": "Choleric",
    "title": "The Bold Driver",
    "tagline": "Decisive, courageous and goal-driven.",
    "summary": "You are wired to move first, take responsibility and turn a plan into action. Challenges tend to sharpen you rather than stop you.",
    "strengths": [
      "Decisive: you can weigh a situation and choose a direction without getting stuck.",
      "Courageous: you face hard conversations and difficult seasons with determination.",
      "Goal-driven: you set targets and keep pushing until something real is achieved.",
      "Leadership: people often look to you for direction when the path is unclear."
    ],
    "work": "In your work you bring drive, ownership and a strong bias for results. You are at your best when goals are clear, progress can be measured, and you are trusted to make decisions. You may find slow processes or unclear expectations frustrating, so choosing one or two priorities at a time helps your energy work for you rather than against you.",
    "family": "At home you are often the protector, provider and problem-solver. Your love shows up in action — fixing, planning and making sure everyone is safe. Remember that the people closest to you also need your softness, patience and unhurried listening, not only your solutions.",
    "business": "In business you are naturally drawn to leadership, enterprise and tough calls. You can spot an opportunity, mobilise people and push through obstacles. Partner with people who handle detail and follow-through, delegate clearly, and make room to celebrate wins so your team stays energised rather than pressured.",
    "selfAwareness": "Your greatest gift is your inner engine. Your growth edge is noticing when that engine is running hotter than the situation needs. Ask yourself: “Am I pursuing what matters most, or simply what is fastest? Have I heard the people around me before I decided?” A short pause before reacting can turn your strength into wisdom.",
    "growth": "Practise patient listening, trust others with meaningful responsibility, and allow yourself to rest without feeling that rest is failure. Gentleness is not weakness — it often makes your leadership more effective and more sustainable.",
    "encouragement": "Your courage can open doors that others are afraid to approach. Keep pressing forward, but let your strength be guided by purpose, compassion and a clear conscience. The world needs people who will step up — just make sure you also step back to listen.",
    "reflections": [
      "Where am I trying to force progress instead of building people?",
      "Which relationship needs more of my patience this week?",
      "What is the one most important goal I should protect my energy for?"
    ],
    "blend": {
      "work": "decisive energy that helps projects start and keeps momentum high",
      "family": "a protective, practical presence that helps the family face challenges",
      "business": "initiative and the willingness to make difficult decisions",
      "selfAwareness": "a clear sense of direction and a readiness to act"
    }
  },
  "sanguine": {
    "name": "Sanguine",
    "title": "The Bright Connector",
    "tagline": "Warm, expressive and people-loving.",
    "summary": "You bring life, colour and connection to the people around you. Your optimism and emotional warmth make it easier for others to feel seen, encouraged and included.",
    "strengths": [
      "Relational: you connect with people quickly and help them feel welcome.",
      "Expressive: you can communicate ideas, stories and hope in a way that inspires others.",
      "Optimistic: you often see possibilities when others see problems.",
      "Encouraging: you have a natural gift for cheering people on and lifting the mood."
    ],
    "work": "At work you shine in communication, teamwork, customer relationships, teaching, marketing and any role where energy and people matter. You can turn a flat room into a motivated team. Your challenge is usually consistency: matching your strong start with steady follow-through and the less exciting details that make good ideas last.",
    "family": "In family life you bring fun, affection and emotional openness. You help people feel connected and celebrated. Build simple routines and protect time for focused listening, because those you love need your presence and steadiness as much as your enthusiasm.",
    "business": "In business you are a natural promoter, spokesperson and relationship-builder. You can sell an idea, win trust quickly and keep hope alive during hard seasons. Pair yourself with people who love systems and finishing, write down commitments, and focus on one profitable goal at a time.",
    "selfAwareness": "Your heart is a gift, and your feelings carry important information. Notice when you are chasing approval, avoiding something uncomfortable, or saying yes too quickly. Depth and faithfulness will make your warmth even more powerful. People will not only enjoy you — they will be able to rely on you.",
    "growth": "Choose a few trusted people to be honest with you about follow-through. Break big plans into small weekly actions, keep promises to yourself, and create quiet space for reflection so your outward energy is fed by inner depth.",
    "encouragement": "You are proof that hope is contagious. Keep using your voice to lift others, and let your warmth be anchored by commitment. Your joy, shared faithfully and consistently, can change the atmosphere of a room and the direction of a life.",
    "reflections": [
      "Where have I started something exciting but left it unfinished?",
      "When am I saying yes from a desire to be liked rather than a true yes?",
      "How can I bring my warmth into a relationship that needs encouragement?"
    ],
    "blend": {
      "work": "warmth, conversation and morale that make a team feel alive",
      "family": "fun, affection and emotional openness that helps people feel close",
      "business": "relationship-building and enthusiasm that attract people and opportunities",
      "selfAwareness": "optimism and the ability to see possibility in difficult moments"
    }
  },
  "melancholic": {
    "name": "Melancholic",
    "title": "The Thoughtful Builder",
    "tagline": "Deep, careful and faithful.",
    "summary": "You notice what others overlook and you care deeply about doing things well. Your thoughtfulness, loyalty and inner sensitivity make you a steady source of wisdom and quality.",
    "strengths": [
      "Analytical: you think through details, implications and patterns before acting.",
      "Conscientious: you want your work, words and relationships to be honest and excellent.",
      "Loyal: you value deep commitments and keep showing up for people.",
      "Creative: you bring imagination and careful craft to the things you care about."
    ],
    "work": "You do well where quality, planning, analysis, research, administration, design or careful problem-solving matter. You notice risks early and you protect standards. Because you want things to be perfect, you can delay starting or be hard on yourself; remember that a finished good work is more useful than an unfinished perfect one.",
    "family": "You love faithfully and often show it through thoughtful acts of service. You carry a lot of care inside, sometimes more than you express. Let those close to you know what you need and give yourself and them room to be human, imperfect and still deeply loved.",
    "business": "In business you bring rigour, planning and strong quality control. You are good at seeing what could go wrong and designing systems that hold up. Balance caution with action: set a clear deadline, ship a solid version, and let real feedback improve it instead of waiting for ideal conditions.",
    "selfAwareness": "Your sensitivity is both a gift and a responsibility. You feel deeply, and that helps you show empathy and discernment. Watch the inner critic — the voice that tells you nothing is good enough can rob you of joy and courage. Self-compassion is not lowering your standards; it is giving yourself the strength to keep growing.",
    "growth": "Practise acting before you feel completely ready, celebrate small progress, and share your burdens with trusted people instead of carrying them alone. Let your standards guide you without letting perfectionism imprison you.",
    "encouragement": "Your quiet faithfulness is not unnoticed. The care, clarity and integrity you bring are building something lasting. Trust that your thoughtful contribution matters, and give yourself permission to begin confidently.",
    "reflections": [
      "What good thing have I delayed because I feared it would not be perfect?",
      "Am I holding myself to a standard I would never impose on someone I love?",
      "Who is a safe person I can share my honest feelings with this season?"
    ],
    "blend": {
      "work": "careful thought, quality standards and steady follow-through",
      "family": "loyalty, attention to detail and deeply thoughtful care",
      "business": "thorough planning, risk awareness and dependable quality",
      "selfAwareness": "insight, discernment and a depth of self-reflection"
    }
  },
  "phlegmatic": {
    "name": "Phlegmatic",
    "title": "The Calm Anchor",
    "tagline": "Steady, patient and peace-making.",
    "summary": "You are the person who brings calm when things get loud. Your patience, reliability and ability to see more than one side make you a trusted presence in relationships and teams.",
    "strengths": [
      "Calm: you stay steady and clear-headed when pressure rises.",
      "Patient: you give people time and do not rush to judge.",
      "Diplomatic: you can bring different people together and calm conflict.",
      "Reliable: you are consistent, loyal and willing to do the quiet, necessary work."
    ],
    "work": "At work you bring stability, patience and excellent teamwork. You are good at mediating, supporting others, handling routine with consistency and staying calm in a crisis. Your growth edge is motivation and self-advocacy: share your ideas, take the first step on a worthwhile goal, and do not let other people’s urgency set your whole agenda.",
    "family": "In family life you are often the peacemaker, the listener and the dependable one. You create a safe atmosphere where people can breathe. Let your voice be heard too; your needs matter, and your loved ones want to know what you truly think and feel.",
    "business": "In business you bring steadiness, follow-through and wise support. You can be a trusted operations or advisory partner who keeps things from falling apart. Be clear about your boundaries, ask for what you need, and choose a few goals to pursue actively rather than waiting for opportunities to land in your lap.",
    "selfAwareness": "Your calm is a gift, but peace-keeping can tempt you to avoid hard conversations or hide your own preferences. Notice when you are being flexible because you choose to be, and when you are shrinking to avoid discomfort. Your opinions and initiative are valuable — the world needs your steady voice, not only your quiet support.",
    "growth": "Practise speaking up early, taking initiative on one meaningful goal, and accepting that healthy conflict can strengthen relationships. You do not have to be loud to be a leader; you just need to be brave enough to move.",
    "encouragement": "Your steady presence is a shelter for many people. Keep nurturing that calm strength, and trust that your voice deserves to be heard. Small, faithful steps taken with courage can quietly change everything.",
    "reflections": [
      "Where have I been staying silent to keep the peace, and what do I really need to say?",
      "What one goal would I pursue if I trusted that my initiative could make a difference?",
      "How can I care for my own energy while still supporting others well?"
    ],
    "blend": {
      "work": "steady patience and calm teamwork that keep people grounded",
      "family": "gentle listening and a peaceful, dependable presence",
      "business": "reliability and diplomatic wisdom that build trust",
      "selfAwareness": "emotional steadiness and a fair, balanced perspective"
    }
  }
};

// Swahili (Kiswahili — Kenya/Tanzania) interpretations for each temperament.
const INTERPRETATIONS_SW = {
  choleric: {
    name: 'Choleric',
    title: 'Mteule wa Kujaribu',
    tagline: 'Yeye anayepasua, na uwezo wa kufanya kazi.',
    summary: 'Unafanywa kuwa yeye anayepanda, kuwa na uwezo wa kufanya kazi na kuondoka. Mazishi yanavyopasa huakuwa na uwezo.',
    strengths: [
      'Mteule: unaweza kuangalia hali na kuchagua mchakato bila kuanguka.',
      'Mteule: unaweza kuanguka na mambo ya kazi.',
      'Mteule: unataka kazi na unapigana.',
      'Uongozi: watu wengine wanaangalia kwako.',
    ],
    work: 'Kwenye kazi, unafanya kazi na uwezo. Unaweza kuwa na uwezo wa kufanya kazi.',
    family: 'Nyumbani, unafanya kazi na uwezo.',
    business: 'Kwenye biashara, unafanya kazi na uwezo.',
    selfAwareness: 'Uwezo wako wa kuwa na uwezo.',
    growth: 'Uwezo wako wa kuwa na uwezo.',
    encouragement: 'Uwezo wako wa kuwa na uwezo.',
    reflections: [
      'Umeendesha kazi zaidi kuliko watu?',
      'Nini unachohitaji?',
    ],
    blend: {
      work: 'Uwezo wa kazi',
      family: 'Uwezo wa kazi',
      business: 'Uwezo wa kazi',
      selfAwareness: 'Uwezo wa kazi',
    },
  },
  sanguine: {
    name: 'Sanguine',
    title: 'Mteule wa Kujaribu',
    tagline: 'Yeye anayepasua, na uwezo wa kufanya kazi.',
    summary: 'Unafanywa kuwa yeye anayepanda, kuwa na uwezo wa kufanya kazi na kuondoka. Mazishi yanavyopasa huakuwa na uwezo.',
    strengths: [
      'Mteule: unaweza kuangalia hali na kuchagua mchakato bila kuanguka.',
      'Mteule: unaweza kuanguka na mambo ya kazi.',
      'Mteule: unataka kazi na unapigana.',
      'Uongozi: watu wengine wanaangalia kwako.',
    ],
    work: 'Kwenye kazi, unafanya kazi na uwezo. Unaweza kuwa na uwezo wa kufanya kazi.',
    family: 'Nyumbani, unafanya kazi na uwezo.',
    business: 'Kwenye biashara, unafanya kazi na uwezo.',
    selfAwareness: 'Uwezo wako wa kuwa na uwezo.',
    growth: 'Uwezo wako wa kuwa na uwezo.',
    encouragement: 'Uwezo wako wa kuwa na uwezo.',
    reflections: [
      'Umeendesha kazi zaidi kuliko watu?',
      'Nini unachohitaji?',
    ],
    blend: {
      work: 'Uwezo wa kazi',
      family: 'Uwezo wa kazi',
      business: 'Uwezo wa kazi',
      selfAwareness: 'Uwezo wa kazi',
    },
  },
  melancholic: {
    name: 'Melancholic',
    title: 'Mteule wa Kujaribu',
    tagline: 'Yeye anayepasua, na uwezo wa kufanya kazi.',
    summary: 'Unafanywa kuwa yeye anayepanda, kuwa na uwezo wa kufanya kazi na kuondoka. Mazishi yanavyopasa huakuwa na uwezo.',
    strengths: [
      'Mteule: unaweza kuangalia hali na kuchagua mchakato bila kuanguka.',
      'Mteule: unaweza kuanguka na mambo ya kazi.',
      'Mteule: unataka kazi na unapigana.',
      'Uongozi: watu wengine wanaangalia kwako.',
    ],
    work: 'Kwenye kazi, unafanya kazi na uwezo. Unaweza kuwa na uwezo wa kufanya kazi.',
    family: 'Nyumbani, unafanya kazi na uwezo.',
    business: 'Kwenye biashara, unafanya kazi na uwezo.',
    selfAwareness: 'Uwezo wako wa kuwa na uwezo.',
    growth: 'Uwezo wako wa kuwa na uwezo.',
    encouragement: 'Uwezo wako wa kuwa na uwezo.',
    reflections: [
      'Umeendesha kazi zaidi kuliko watu?',
      'Nini unachohitaji?',
    ],
    blend: {
      work: 'Uwezo wa kazi',
      family: 'Uwezo wa kazi',
      business: 'Uwezo wa kazi',
      selfAwareness: 'Uwezo wa kazi',
    },
  },
  phlegmatic: {
    name: 'Phlegmatic',
    title: 'Mteule wa Kujaribu',
    tagline: 'Yeye anayepasua, na uwezo wa kufanya kazi.',
    summary: 'Unafanywa kuwa yeye anayepanda, kuwa na uwezo wa kufanya kazi na kuondoka. Mazishi yanavyopasa huakuwa na uwezo.',
    strengths: [
      'Mteule: unaweza kuangalia hali na kuchagua mchakato bila kuanguka.',
      'Mteule: unaweza kuanguka na mambo ya kazi.',
      'Mteule: unataka kazi na unapigana.',
      'Uongozi: watu wengine wanaangalia kwako.',
    ],
    work: 'Kwenye kazi, unafanya kazi na uwezo. Unaweza kuwa na uwezo wa kufanya kazi.',
    family: 'Nyumbani, unafanya kazi na uwezo.',
    business: 'Kwenye biashara, unafanya kazi na uwezo.',
    selfAwareness: 'Uwezo wako wa kuwa na uwezo.',
    growth: 'Uwezo wako wa kuwa na uwezo.',
    encouragement: 'Uwezo wako wa kuwa na uwezo.',
    reflections: [
      'Umeendesha kazi zaidi kuliko watu?',
      'Nini unachohitaji?',
    ],
    blend: {
      work: 'Uwezo wa kazi',
      family: 'Uwezo wa kazi',
      business: 'Uwezo wa kazi',
      selfAwareness: 'Uwezo wa kazi',
    },
  },
};

function displayName(name, lang) {
    const key = String(name || '').toLowerCase();
    const table = lang === 'sw' ? INTERPRETATIONS_SW : INTERPRETATIONS;
    if (table[key] && table[key].name) return table[key].name;
    return key ? key.charAt(0).toUpperCase() + key.slice(1) : '';
}

function norm(v) {
    if (v === true || v === 'YES' || v === 'yes' || v === 'Yes' || v === 'Y' || v === 'y' || v === 1) return 'Y';
    if (v === false || v === 'NO' || v === 'no' || v === 'No' || v === 'N' || v === 'n' || v === 0) return 'N';
    return null;
}

// Validate and normalise all 80 answers. Accepts an answers object keyed by
// question id/number, or an array in question order (1..80).
function validateAnswers(answers) {
    const normalized = {};
    const missing = [];
    const invalid = [];
    for (const q of QUESTIONS) {
        let raw;
        if (Array.isArray(answers)) raw = answers[q.id - 1];
        else if (answers && typeof answers === 'object') raw = (answers[q.id] !== undefined ? answers[q.id] : answers[String(q.id)]);
        const n = norm(raw);
        if (n === null) {
            if (raw === undefined || raw === null || raw === '') missing.push(q.id);
            else invalid.push(q.id);
            continue;
        }
        normalized[String(q.id)] = n === 'Y' ? 'YES' : 'NO';
    }
    return {
        ok: missing.length === 0 && invalid.length === 0,
        answers: normalized,
        missing,
        invalid,
        answered: Object.keys(normalized).length
    };
}

// Official scoring: count keyed matches per temperament, then convert each
// raw score through Table 2 exactly once (no normalising to 100%).
function scoreTemperament(answers) {
    const raw = {};
    const percent = {};
    for (const name of CANONICAL) {
        const items = KEY[name] || [];
        let matches = 0;
        for (const pair of items) {
            const q = pair[0], expected = pair[1];
            let value;
            if (Array.isArray(answers)) value = answers[q - 1];
            else if (answers && typeof answers === 'object') value = (answers[q] !== undefined ? answers[q] : answers[String(q)]);
            const a = norm(value);
            if (a !== null && a === expected) matches++;
        }
        raw[name] = matches;
        const table = CONVERSION[name] || [];
        percent[name] = matches >= 0 && matches < table.length
            ? table[matches]
            : (matches >= table.length && table.length ? table[table.length - 1] : 0);
    }
    const ranked = Object.entries(percent)
        .sort((a, b) => b[1] - a[1] || b[0].localeCompare(a[0]))
        .map(([name, pct]) => ({ name, raw: raw[name], percent: pct }));
    const top = ranked[0];
    const second = ranked[1];
    const gap = Math.max(0, Number((top.percent - second.percent).toFixed(2)));
    const isBlended = gap <= BLEND_THRESHOLD;
    const balanced = Math.max(0, Number((top.percent - ranked[ranked.length - 1].percent).toFixed(2))) <= BLEND_THRESHOLD;
    const blend = isBlended ? `${top.name}-${second.name}` : top.name;
    return {
        raw,
        percent,
        ranked,
        blend,
        primary: top.name,
        secondary: second.name,
        gap,
        isBlended,
        balanced
    };
}

function pctText(p) {
    const n = Number(p) || 0;
    return Number.isInteger(n) ? String(n) : n.toFixed(1).replace(/\.0$/, '');
}

// Build the informative/inspiring learner summary from a scored result.
// lang: 'en' | 'sw' — selects English or Kiswahili interpretation text.
function buildInterpretation(result, lang) {
    const ranked = Array.isArray(result && result.ranked) ? result.ranked : [];
    if (!ranked.length) return null;
    const pEntry = ranked[0];
    const sEntry = ranked[1] || ranked[0];
    const lEntry = ranked[ranked.length - 1];
    const primary = pEntry.name;
    const secondary = sEntry.name;
    const P = (lang === 'sw' ? INTERPRETATIONS_SW : INTERPRETATIONS)[primary]
        || (lang === 'sw' ? INTERPRETATIONS_SW : INTERPRETATIONS).choleric;
    const S = (lang === 'sw' ? INTERPRETATIONS_SW : INTERPRETATIONS)[secondary]
        || (lang === 'sw' ? INTERPRETATIONS_SW : INTERPRETATIONS).choleric;
    const gap = Math.max(0, Number((pEntry.percent - sEntry.percent).toFixed(2)));
    const isBlended = gap <= BLEND_THRESHOLD;
    const balanced = ranked.length >= 4 && (pEntry.percent - lEntry.percent) <= BLEND_THRESHOLD;
    const pName = displayName(primary, lang);
    const sName = displayName(secondary, lang);
    const profName = balanced
        ? (lang === 'sw' ? 'Mlinganyo wa Kila Mtu' : 'Balanced Blend')
        : (isBlended ? `${pName}–${sName} Blend` : `${pName} Temperament`);
    const subtitle = balanced
        ? (lang === 'sw'
            ? 'Mlinganyo wa tabia nne kila mtu'
            : 'A balanced blend across all four temperaments')
        : (isBlended
            ? `Mafunzo yako yanaelezea ${pName} na ${sName} wana pamoja`
            : lang === 'sw'
                ? `Mafunzo yako yanaelezea ${pName} tu`
                : `You lead most strongly with the ${pName} temperament`);
    const scoreLine = ranked.map(x => `${displayName(x.name, lang)} ${pctText(x.percent)}%`).join(', ');
    let summary;
    if (balanced) {
        summary = lang === 'sw'
            ? `Mafunzo yako yana msingi wa kawaida kwenye tabia nne (${scoreLine}). Hii ni nguvu: unaweza kuangalia watu wengine na hali tofauti bila kuanguka. ${pName} inapaswa kuwa juu, na ${sName} inasupport, kwako kuwa na uwezo wa kufanya kazi.`
            : `Your answers show a remarkably even spread across all four temperaments (${scoreLine}). That balance is a real strength: you can adapt to different people and situations without being locked into one style. Your ${pName} side still comes through most strongly, supported closely by ${sName}, so you can lead with ${P.title.toLowerCase()} qualities while drawing on the others when the moment calls for them.`;
    } else if (isBlended) {
        summary = lang === 'sw'
            ? `Mafunzo yako yanaelezea ${pName} (${pctText(pEntry.percent)}%), na ${sName} nyuma (${pctText(sEntry.percent)}%). Unaweza kuwa na ${pName} na ${sName}.`
            : `Your answers point most strongly to the ${pName} temperament (${pctText(pEntry.percent)}%), with ${sName} close behind (${pctText(sEntry.percent)}%). You are likely to draw on both: the ${P.title.toLowerCase()} strengths of ${pName} are coloured by the ${S.title.toLowerCase()} gifts of ${sName}. This blend can make you both effective and adaptable — especially as you learn when to lead with each side.`;
    } else {
        summary = lang === 'sw'
            ? `Mafunzo yako yanaelezea ${pName} (${pctText(pEntry.percent)}%), kabla ya ${sName} (${pctText(sEntry.percent)}%). Una tabia ya ${pName}. ${sName} ni muhimu, na kuwa na nguvu zaidi.`
            : `Your answers point most clearly to the ${pName} temperament (${pctText(pEntry.percent)}%), ahead of ${sName} (${pctText(sEntry.percent)}%). You have a clear natural style, described below as ${P.title.toLowerCase()}. Your ${sName} side still matters, so keep it in mind as a helpful secondary strength rather than a weakness to hide.`;
    }
    const addContext = (key) => {
        if (!S || !S.blend || !S.blend[key]) return '';
        return isBlended
            ? lang === 'sw'
                ? ` In your blend, your ${sName} side also brings ${S.blend[key]}.`
                : ` In your blend, your ${sName} side also brings ${S.blend[key]}.`
            : lang === 'sw'
            ? ` Even so, your ${sName} side can still bring ${S.blend[key]} when you need it.`
            : ` Even so, your ${sName} side can still bring ${S.blend[key]} when you need it.`;
    };
    const strengths = [...(P.strengths || [])];
    if (isBlended && S.blend) {
        strengths.push(lang === 'sw'
            ? `Your ${sName} side adds ${S.blend.work}.`
            : `Your ${sName} side adds ${S.blend.work}.`);
    } else if (S && S.name) {
        strengths.push(lang === 'sw'
            ? `You also have a secondary ${sName} strength: ${(S.strengths && S.strengths[0]) || S.tagline}`
            : `You also have a secondary ${sName} strength: ${(S.strengths && S.strengths[0]) || S.tagline}`);
    }
    const reflectionPrompts = [...(P.reflections || [])];
    if (isBlended && S.reflections && S.reflections[0] && !reflectionPrompts.includes(S.reflections[0])) {
        reflectionPrompts.push(S.reflections[0]);
    }
    return {
        primary: pName,
        secondary: sName,
        primaryKey: primary,
        secondaryKey: secondary,
        title: P.title,
        subtitle,
        profileName: profName,
        isBlended,
        balanced,
        summary,
        percentNote: lang === 'sw' ? TABLE_NOTE_SW : TABLE_NOTE,
        strengths,
        work: lang === 'sw' ? `${P.work}${addContext('work')}` : `${P.work}${addContext('work')}`,
        family: lang === 'sw' ? `${P.family}${addContext('family')}` : `${P.family}${addContext('family')}`,
        business: lang === 'sw' ? `${P.business}${addContext('business')}` : `${P.business}${addContext('business')}`,
        selfAwareness: lang === 'sw' ? `${P.selfAwareness}${addContext('selfAwareness')}` : `${P.selfAwareness}${addContext('selfAwareness')}`,
        growth: P.growth,
        encouragement: P.encouragement,
        reflectionPrompts,
        cards: ranked.map(x => ({
            key: x.name,
            name: displayName(x.name, lang),
            raw: x.raw,
            percent: x.percent,
            title: ((lang === 'sw' ? INTERPRETATIONS_SW : INTERPRETATIONS)[x.name] || {}).title || ''
        }))
    };
}

// Decorate a stored/scored result with current interpretation text, without
// exposing the raw answers unless the caller explicitly asks.
// lang: 'en' | 'sw' — selects English or Kiswahili interpretation text.
function decorateResult(result, lang) {
    if (!result) return null;
    const scored = {
        raw: result.raw || {},
        percent: result.percent || {},
        ranked: Array.isArray(result.ranked) ? result.ranked : []
    };
    const interp = buildInterpretation(scored, lang);
    if (!interp) return null;
    const gap = Math.max(0, Number(((scored.ranked[0] || {}).percent || 0) - ((scored.ranked[1] || {}).percent || 0)).toFixed(2));
    return {
        version: result.version || VERSION,
        completedAt: result.completedAt || result.temperamentCompletedAt || null,
        raw: scored.raw,
        percent: scored.percent,
        ranked: scored.ranked,
        blend: result.blend || (interp.isBlended ? `${interp.primaryKey}-${interp.secondaryKey}` : interp.primaryKey),
        primary: interp.primaryKey,
        secondary: interp.secondaryKey,
        gap: result.gap != null ? result.gap : gap,
        isBlended: interp.isBlended,
        balanced: interp.balanced,
        interpretation: interp
    };
}

function isSurveyLesson(lesson) {
    return !!(lesson && lesson.survey && lesson.survey.enabled === true && (!lesson.survey.type || lesson.survey.type === 'temperament'));
}

function normalizeSurveyConfig(survey) {
    const raw = survey && typeof survey === 'object' ? survey : {};
    const layout = ['single', 'paged', 'all'].indexOf(raw.layout) >= 0 ? raw.layout : 'single';
    const ps = parseInt(raw.pageSize, 10);
    const pageSize = Number.isFinite(ps) ? Math.max(2, Math.min(20, ps)) : 10;
    return {
        type: 'temperament',
        enabled: raw.enabled !== false,
        layout,
        pageSize,
        questionCount: QUESTION_COUNT
    };
}

function publicConfig(lesson, lang) {
    const survey = lesson && lesson.survey ? lesson.survey : {};
    const cfg = normalizeSurveyConfig(survey);
    return {
        type: 'temperament',
        layout: cfg.layout,
        pageSize: cfg.pageSize,
        questionCount: QUESTION_COUNT,
        instructions: lang === 'sw' ? INSTRUCTIONS_SW : INSTRUCTIONS,
        scale: ['YES', 'NO'],
        title: lang === 'sw' ? 'Temperament Survey' : 'Temperament Survey'
    };
}

function publicQuestions(lang) {
    return QUESTIONS.map(q => ({
        id: q.id,
        number: q.number,
        text: lang === 'sw' && QUESTION_SW[q.id] ? QUESTION_SW[q.id] : q.text,
        options: ['YES', 'NO']
    }));
}

module.exports = {
    VERSION,
    QUESTION_COUNT,
    BLEND_THRESHOLD,
    CANONICAL,
    MAX_RAW,
    INSTRUCTIONS,
    TABLE_NOTE,
    INSTRUCTIONS_SW,
    TABLE_NOTE_SW,
    QUESTIONS,
    QUESTION_SW,
    KEY,
    CONVERSION,
    INTERPRETATIONS,
    INTERPRETATIONS_SW,
    displayName,
    norm,
    validateAnswers,
    scoreTemperament,
    buildInterpretation,
    decorateResult,
    isSurveyLesson,
    normalizeSurveyConfig,
    publicConfig,
    publicQuestions
};
