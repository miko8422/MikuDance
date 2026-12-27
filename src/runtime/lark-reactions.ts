// Feishu message-reaction emoji types, from the Open Platform list
// (im-v1/message-reaction/emojis-introduce). Values are case-sensitive on the
// API; resolveReactionEmoji() accepts any casing and returns the exact type.

export const FEISHU_REACTION_EMOJI = [
  'OK', 'THUMBSUP', 'THANKS', 'MUSCLE', 'FINGERHEART', 'APPLAUSE', 'FISTBUMP', 'JIAYI', 'DONE',
  'SMILE', 'BLUSH', 'LAUGH', 'SMIRK', 'LOL', 'FACEPALM', 'LOVE', 'WINK', 'PROUD', 'WITTY', 'SMART',
  'SCOWL', 'THINKING', 'SOB', 'CRY', 'ERROR', 'NOSEPICK', 'HAUGHTY', 'SLAP', 'SPITBLOOD', 'TOASTED',
  'GLANCE', 'DULL', 'INNOCENTSMILE', 'JOYFUL', 'WOW', 'TRICK', 'YEAH', 'ENOUGH', 'TEARS',
  'EMBARRASSED', 'KISS', 'SMOOCH', 'DROOL', 'OBSESSED', 'MONEY', 'TEASE', 'SHOWOFF', 'COMFORT',
  'CLAP', 'PRAISE', 'STRIVE', 'XBLUSH', 'SILENT', 'WAVE', 'WHAT', 'FROWN', 'SHY', 'DIZZY',
  'LOOKDOWN', 'CHUCKLE', 'WAIL', 'CRAZY', 'WHIMPER', 'HUG', 'BLUBBER', 'WRONGED', 'HUSKY', 'SHHH',
  'SMUG', 'ANGRY', 'HAMMER', 'SHOCKED', 'TERROR', 'PETRIFIED', 'SKULL', 'SWEAT', 'SPEECHLESS',
  'SLEEP', 'DROWSY', 'YAWN', 'SICK', 'PUKE', 'BETRAYED', 'HEADSET', 'EatingFood', 'MeMeMe', 'Sigh',
  'Typing', 'Lemon', 'Get', 'LGTM', 'OnIt', 'OneSecond', 'VRHeadset', 'YouAreTheBest', 'SALUTE',
  'SHAKE', 'HIGHFIVE', 'UPPERLEFT', 'ThumbsDown', 'SLIGHT', 'TONGUE', 'EYESCLOSED', 'RoarForYou',
  'CALF', 'BEAR', 'BULL', 'RAINBOWPUKE', 'ROSE', 'HEART', 'PARTY', 'LIPS', 'BEER', 'CAKE', 'GIFT',
  'CUCUMBER', 'Drumstick', 'Pepper', 'CANDIEDHAWS', 'BubbleTea', 'Coffee', 'Yes', 'No', 'OKR',
  'CheckMark', 'CrossMark', 'MinusOne', 'Hundred', 'AWESOMEN', 'Pin', 'Alarm', 'Loudspeaker',
  'Trophy', 'Fire', 'BOMB', 'Music', 'XmasTree', 'Snowman', 'XmasHat', 'FIREWORKS', '2022',
  'REDPACKET', 'FORTUNE', 'LUCK', 'FIRECRACKER', 'StickyRiceBalls', 'HEARTBROKEN', 'POOP',
  'StatusFlashOfInspiration', '18X', 'CLEAVER', 'Soccer', 'Basketball', 'GeneralDoNotDisturb',
  'Status_PrivateMessage', 'GeneralInMeetingBusy', 'StatusReading', 'StatusInFlight',
  'GeneralBusinessTrip', 'GeneralWorkFromHome', 'StatusEnjoyLife', 'GeneralTravellingCar',
  'StatusBus', 'GeneralSun', 'GeneralMoonRest', 'MoonRabbit', 'Mooncake', 'JubilantRabbit', 'TV',
  'Movie', 'Pumpkin', 'BeamingFace', 'Delighted', 'ColdSweat', 'FullMoonFace', 'Partying', 'GoGoGo',
  'ThanksFace', 'SaluteFace', 'Shrug', 'ClownFace', 'HappyDragon',
] as const;

export type FeishuReactionEmoji = typeof FEISHU_REACTION_EMOJI[number];

const BY_LOWER = new Map<string, FeishuReactionEmoji>(
  FEISHU_REACTION_EMOJI.map(e => [e.toLowerCase(), e] as const),
);

/** Exact Feishu emoji_type for `input` (any casing), or undefined if unknown. */
export function resolveReactionEmoji(input: string | undefined): FeishuReactionEmoji | undefined {
  if (!input) return undefined;
  return BY_LOWER.get(input.trim().toLowerCase());
}

/** Mood shortlist for agent prompts; any type above is still accepted. */
export const REACTION_MOODS: ReadonlyArray<{ mood: string; emoji: readonly FeishuReactionEmoji[] }> = [
  { mood: 'happy / pleased', emoji: ['SMILE', 'JOYFUL', 'BeamingFace', 'Delighted', 'CHUCKLE'] },
  { mood: 'amused', emoji: ['LAUGH', 'LOL', 'SMIRK', 'TONGUE', 'TRICK'] },
  { mood: 'affectionate / warm', emoji: ['HEART', 'FINGERHEART', 'HUG', 'LOVE', 'BLUSH', 'SHY', 'ROSE'] },
  { mood: 'proud / confident', emoji: ['PROUD', 'SMUG', 'SHOWOFF', 'SMART', 'WITTY'] },
  { mood: 'done / success', emoji: ['DONE', 'CheckMark', 'LGTM', 'Trophy', 'Hundred', 'PARTY', 'FIREWORKS'] },
  { mood: 'encouraging', emoji: ['MUSCLE', 'STRIVE', 'GoGoGo', 'APPLAUSE', 'CLAP', 'PRAISE', 'YouAreTheBest', 'Fire'] },
  { mood: 'agreeing / on it', emoji: ['OK', 'THUMBSUP', 'Get', 'OnIt', 'OneSecond', 'SALUTE'] },
  { mood: 'thinking / curious', emoji: ['THINKING', 'GLANCE', 'WHAT', 'StatusFlashOfInspiration'] },
  { mood: 'surprised', emoji: ['WOW', 'SHOCKED', 'PETRIFIED'] },
  { mood: 'awkward / helpless', emoji: ['SWEAT', 'ColdSweat', 'FACEPALM', 'EMBARRASSED', 'Shrug', 'SPEECHLESS', 'Sigh'] },
  { mood: 'sad / sorry', emoji: ['CRY', 'SOB', 'TEARS', 'WRONGED', 'HEARTBROKEN', 'COMFORT'] },
  { mood: 'annoyed', emoji: ['ANGRY', 'SCOWL', 'FROWN', 'HAMMER'] },
  { mood: 'problem / failed', emoji: ['ERROR', 'CrossMark', 'BOMB', 'DIZZY'] },
  { mood: 'tired / sleepy', emoji: ['YAWN', 'DROWSY', 'SLEEP', 'GeneralMoonRest'] },
  { mood: 'greeting / thanks', emoji: ['WAVE', 'THANKS', 'ThanksFace', 'SaluteFace'] },
];
