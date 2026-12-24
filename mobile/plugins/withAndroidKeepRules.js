// Adds rules for Android's code shrinker (R8) to the generated project, since android/ isn't kept in git.
//
// react-native-maps brings in WorkManager, which opens a Room 2.5 database as the app starts. Room's own rule keeps
// its database classes but not their constructors, and current R8 takes that literally and removes them, so a
// release build crashed on opening ("Failed to create an instance of class androidx.work.impl.WorkDatabase").
const { withDangerousMod } = require('expo/config-plugins');
const fs = require('fs');
const path = require('path');

const MARK = '# LifeLog: added by plugins/withAndroidKeepRules.js';
const RULES = `${MARK}
-keep class * extends androidx.room.RoomDatabase { <init>(); }
`;

module.exports = (config) =>
  withDangerousMod(config, [
    'android',
    (c) => {
      const file = path.join(c.modRequest.platformProjectRoot, 'app', 'proguard-rules.pro');
      const current = fs.readFileSync(file, 'utf8');
      // The project may be generated again on top of an earlier one: add the rules once.
      if (!current.includes(MARK)) fs.writeFileSync(file, `${current.trimEnd()}\n\n${RULES}`);
      return c;
    },
  ]);
