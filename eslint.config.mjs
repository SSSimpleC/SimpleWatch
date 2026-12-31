import eslint from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

const checkedSources = [
  "**/*.ts",
  "apps/web/src/main.tsx",
  "apps/web/src/VoiceChannel.tsx",
  "apps/web/src/components/ChannelDock.tsx",
  "apps/web/src/pages/{HomePage,DiagnosticsPage}.tsx",
  "apps/web/src/pages/room/BackgroundCall.tsx",
  "apps/web/src/components/VoicePanel.tsx",
  "apps/web/src/components/InputProcessing.tsx",
  "apps/web/src/components/LocalVoiceCheck.tsx",
  "apps/web/src/components/{Prism,CinemaLight}.tsx",
  "apps/web/src/pages/RoomPage.tsx",
  "apps/web/src/pages/AdminPage.tsx",
  "apps/web/src/pages/SettingsPage.tsx",
  "apps/web/src/pages/admin/{SubtitleUpload,CatalogReview,AdminEdgeViews}.tsx",
  "apps/web/src/pages/room/{EpisodeEnd,VodBuffering}.tsx",
  "apps/web/src/pages/room/Live{Director,Sources}.tsx",
  "apps/web/src/pages/room/{SourceSwitch,HostProgramQueue,ObsSetup}.tsx",
  "apps/web/src/pages/room/{ProgramControls,DepartureDecisionDialog,AudienceSeats,SeatIndicators,ViewerReadiness}.tsx",
];

export default tseslint.config(
  {
    ignores: [
      ".cache/**",
      ".conda/**",
      ".local/**",
      ".serena/**",
      "artifacts/**",
      "apps/web/src/vendor/mediamtx-reader.js",
      "apps/web/public/voice/rnnoise-0.8.3/**",
      "coverage/**",
      "dist/**",
      "node_modules/**",
      "output/**",
      "playwright-report/**",
      "test-data/**",
      "test-results/**",
      "tmp/**",
    ],
  },
  eslint.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked.map((config) => ({
    ...config,
    files: checkedSources,
  })),
  {
    files: checkedSources,
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "@typescript-eslint/consistent-type-imports": "error",
      "@typescript-eslint/no-import-type-side-effects": "error",
    },
  },
  {
    files: ["**/*.{js,mjs,cjs}"],
    languageOptions: {
      globals: globals.node,
    },
  },
  {
    files: ["apps/web/public/voice/*-v*.js"],
    languageOptions: {
      globals: {
        ...globals.worker,
        sampleRate: "readonly",
        AudioWorkletProcessor: "readonly",
        registerProcessor: "readonly",
      },
    },
  },
);
