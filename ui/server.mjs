import crypto from "node:crypto";
import http from "node:http";
import { loadConfig } from "../src/config.mjs";
import { recordOwnerIntentEvent } from "../src/intent.mjs";
import { SAVINGS_MODEL, resolveLandscapeEndpoint } from "../src/landscape.mjs";
import { DECISION_STATUSES, recordLivingDecision, retireAxiom, upsertAxiom, upsertHypothesis } from "../src/ontology.mjs";
import { listProjects, loadProject, mutateProject, nowIso } from "../src/store.mjs";
import { runDecisionWatches } from "../src/watch.mjs";

const BRAND_MARK_SVG =
  '<svg class="tg-mark" viewBox="-8 14 1016 692" aria-hidden="true">' +
  '<path fill="#131813" d="M0.02 319.50C-0.31 333.16 0 346.83 0 360.50C0 374.16 0 387.83 0 401.50C0 415.16 0 428.83 0 442.50C0 449.33 0 456.16 0 463C0 469.83 -0.60 476.72 0.34 483.48C1.28 490.23 5.12 496.33 9.91 501.20C14.70 506.06 20.46 509.91 26.49 513.11C38.57 519.50 51.64 523.78 64.37 528.75C89.98 538.76 115.59 548.77 141.21 558.78C192.12 578.67 243.04 598.56 293.96 618.46C319.41 628.41 344.87 638.35 370.33 648.30C395.94 658.31 421.24 669.82 448.28 674.80C475.16 679.76 502.76 680.62 529.96 677.89C543.56 676.52 557.08 674.23 570.25 670.57C583.42 666.91 596 661.46 608.73 656.48C659.80 636.53 710.87 616.57 761.95 596.62C812.86 576.72 863.78 556.83 914.70 536.93C927.42 531.96 940.15 526.99 952.88 522.01C965.61 517.04 978.66 511.87 988.67 502.58C993.67 497.93 997.77 492.07 999.30 485.42C1000.04 482.18 1000 478.81 1000 475.48C1000 471.98 1000 468.48 1000 464.98C1000 451.14 1000 437.31 1000 423.48C1000 396.15 1000 368.81 1000 341.48C1000 327.81 1000 314.15 1000 300.48C1000 293.65 1000.50 286.74 999.29 280.02C998.07 273.31 994.96 266.96 990.45 261.83C981.43 251.56 968.10 246.46 955.60 240.93C943.11 235.39 930.84 229.33 918.95 222.59C895.02 209.04 872.99 192.44 850.69 176.36C839.60 168.36 828.33 160.62 816.68 153.48C805.02 146.35 792.99 139.85 781.09 133.13C769.19 126.41 757.52 119.28 746.27 111.51C735.03 103.74 724.18 95.41 713.09 87.44C701.99 79.46 690.55 71.83 678.11 66.18C665.67 60.53 652.18 57.27 638.54 56.41C624.90 55.56 611.23 56.76 597.57 57.29C583.75 57.82 569.88 57.41 556.16 55.67C529.04 52.23 502.78 43.66 475.69 40.09C462.14 38.30 448.39 37.95 434.79 39.24C421.18 40.54 407.78 43.38 394.48 46.52C381.18 49.67 367.97 53.40 355.39 58.75C342.82 64.09 331 71.14 320.06 79.34C298.07 95.85 279.29 116.18 259.84 135.62C240.51 154.94 220.49 173.65 198.73 190.19C176.84 206.83 153.20 221.21 128.13 232.51C103.21 243.74 77.11 252.13 51.93 262.77C39.34 268.08 26.44 273.49 16.37 282.73C11.34 287.35 7.10 292.88 4.29 299.11C1.40 305.48 0.19 312.50 0.02 319.50Z"/>' +
  '<path fill="#d5a87a" d="M306.71 131.20C304.95 133.19 304.20 136.05 305.10 138.53C306.05 141.16 308.17 143.23 309.89 145.48C313.23 149.85 316.77 154.07 320.56 158.05C328.26 166.13 336.67 173.52 345.43 180.45C354.06 187.27 362.48 194.56 372.30 199.48C377.22 201.94 382.72 203.34 388.20 203C393.85 202.64 399.30 200.72 404.44 198.34C414.41 193.71 423.66 187.65 433.41 182.56C443.31 177.40 453.83 173.37 464.70 170.82C486.43 165.71 509.04 165.35 531.31 166.97C575.68 170.21 619.81 176.19 663.76 183.13C685.65 186.59 707.62 189.85 729.77 190.64C740.93 191.04 752.12 190.62 763.20 189.25C768.66 188.58 774.12 187.85 779.49 186.68C782.26 186.08 785.11 185.67 787.74 184.66C790.36 183.66 792.36 181.13 792.47 178.34C792.57 175.72 790.96 173.26 788.71 171.84C786.33 170.33 783.80 169.02 781.33 167.63C776.53 164.95 771.72 162.29 766.93 159.59C757.20 154.11 747.60 148.40 738.26 142.28C719.73 130.13 702.57 115.96 684.03 103.83C674.83 97.80 665.09 92.38 654.53 89.33C643.80 86.24 632.48 85.88 621.33 86.23C610.17 86.59 599.02 87.45 587.86 87.52C576.69 87.59 565.52 87.01 554.44 85.68C532.43 83.06 510.95 77.26 489.23 72.83C478.29 70.61 467.22 68.87 456.06 68.51C444.90 68.15 433.72 69.21 422.73 71.18C411.91 73.13 401.17 75.57 390.56 78.45C379.78 81.37 369.16 85 359.20 90.04C349.24 95.09 340.02 101.51 331.39 108.59C327.13 112.07 323.01 115.71 318.96 119.43C314.79 123.27 310.44 126.98 306.71 131.20Z"/>' +
  '<path fill="#efdfaf" d="M194.87 229.82C193.04 231.24 191.79 233.43 191.83 235.73C191.87 238.03 193.15 240.26 195.11 241.48C197.06 242.70 199.42 243.19 201.64 243.91C203.85 244.63 206.03 245.47 208.21 246.31C216.91 249.69 225.55 253.43 233.23 258.73C240.91 264.03 247.99 270.31 253.45 277.87C258.91 285.43 262.80 294.09 265.22 303.10C267.64 312.11 268.31 321.51 268.03 330.83C267.75 340.16 265.37 349.30 264.49 358.59C264.05 363.23 263.72 368.31 266.39 372.10C269.06 375.90 273.79 377.67 278.30 378.87C287.32 381.25 296.82 381.21 306.13 380.53C324.74 379.18 343.38 374.47 359.26 364.66C375.13 354.86 388.78 341.75 404.62 331.89C420.47 322.03 437.16 313.63 453.81 305.19C470.61 296.67 487.08 287.40 504.57 280.42C513.24 276.96 522.06 273.81 531.18 271.85C540.31 269.89 549.58 268.64 558.90 268.22C577.55 267.38 596.29 269.66 614.39 274.23C632.48 278.81 649.74 286.12 666.80 293.69C675.33 297.48 683.92 301.18 692.89 303.75C701.86 306.32 711.23 307.27 720.56 307.36C739.22 307.53 757.60 303.14 775.76 298.82C793.92 294.50 812.09 290.19 830.46 286.90C848.83 283.61 867.50 282 886.17 282.01C905 282.01 923.79 284.26 942.22 288.12C946.79 289.07 951.32 290.20 955.84 291.35C958.10 291.92 960.35 292.84 962.65 292.70C964.95 292.57 967.14 291.21 968.27 289.20C969.40 287.20 969.43 284.62 968.35 282.59C967.27 280.55 965.27 279.15 963.32 277.88C959.42 275.32 955.13 273.41 950.84 271.57C933.69 264.21 916.86 256.07 900.71 246.72C884.56 237.36 869.13 226.81 854 215.87C846.44 210.40 839.02 204.72 831.35 199.41C829.44 198.09 827.12 197.22 824.87 197.72C822.62 198.22 820.72 199.73 818.68 200.87C814.62 203.16 810.36 205.12 805.96 206.67C788.37 212.90 769.73 215.95 751.09 216.77C732.44 217.59 713.76 216.49 695.22 214.36C676.68 212.24 658.28 208.99 639.85 206.08C621.25 203.14 602.58 200.63 583.87 198.49C565.32 196.36 546.75 194.54 528.13 193.21C509.51 191.89 490.67 192.26 472.41 196.16C454.16 200.05 438.05 210.30 421.66 219.22C413.46 223.68 404.70 227.34 395.47 228.71C386.24 230.09 376.72 229.29 367.90 226.25C359.08 223.22 351.15 218.03 343.63 212.50C336.11 206.97 328.86 201.09 321.72 195.08C314.58 189.07 307.67 182.79 301.23 176.03C298.01 172.65 295.03 169.06 292.04 165.48C290.55 163.69 289.30 161.66 287.61 160.08C285.93 158.49 283.48 157.77 281.24 158.28C279 158.80 277.30 160.58 275.64 162.22C273.98 163.86 272.31 165.50 270.64 167.13C267.30 170.39 263.94 173.62 260.54 176.82C253.75 183.22 246.83 189.49 239.75 195.57C232.67 201.64 225.43 207.54 218.02 213.21C214.31 216.04 210.56 218.82 206.77 221.54C202.84 224.35 198.68 226.88 194.87 229.82Z"/>' +
  '<path fill="#dae8c7" d="M30.05 375.55C30.25 378.37 32.16 380.66 34.34 382.46C36.52 384.27 38.76 386 40.99 387.76C45.44 391.27 49.89 394.77 54.38 398.23C63.49 405.24 72.76 412.09 82.63 418C92.49 423.90 103.06 428.81 114.28 431.33C125.50 433.85 137.18 433.76 148.57 432.17C159.96 430.58 171.13 427.72 182.48 425.89C193.84 424.05 205.52 423.45 216.78 425.76C228.04 428.07 238.60 433.15 248.18 439.51C257.76 445.87 266.50 453.41 274.91 461.25C283.32 469.10 291.39 477.29 299.46 485.48C303.43 489.52 307.10 493.95 311.45 497.53C313.62 499.32 316.62 499.36 319.44 499.09C322.43 498.81 325.42 498.53 328.40 498.21C351.26 495.73 374.22 493.18 396.47 487.38C407.60 484.48 418.55 480.88 429.11 476.35C439.68 471.81 449.56 465.86 459.47 460.03C469.38 454.20 479.33 448.35 489.95 443.93C500.56 439.50 511.86 436.78 523.30 435.62C546.17 433.30 569.09 438.20 591.70 442.42C614.31 446.65 636.96 450.75 659.86 452.90C705.66 457.21 751.77 453.31 797.66 450.20C803.32 449.82 808.97 449.44 814.62 449.05C817.45 448.86 820.41 449.05 822.97 447.89C825.68 446.67 828.13 444.86 830.69 443.29C840.51 437.30 850.39 431.41 860.22 425.45C879.87 413.51 899.26 401.09 917.86 387.57C927.16 380.80 936.27 373.79 945.24 366.58C949.65 363.03 954.03 359.44 958.39 355.81C960.57 354 962.75 352.20 964.89 350.34C967.16 348.38 969.53 346.20 969.89 343.24C970.23 340.45 970 337.59 970 334.76C970 331.92 970.38 328.90 969.02 326.45C967.67 324.01 964.75 323.02 962.03 322.25C959.14 321.44 956.24 320.66 953.35 319.87C942.25 316.85 931.03 314.22 919.64 312.64C897.03 309.49 874 309.44 851.35 312.34C828.54 315.26 806.12 320.59 783.75 325.91C761.37 331.23 738.64 335.98 715.65 335.50C704.15 335.26 692.76 333.09 681.72 329.88C670.68 326.66 660.27 321.65 649.76 316.98C639.25 312.31 628.67 307.73 617.66 304.40C606.66 301.07 595.37 298.66 583.95 297.34C572.52 296.03 560.94 295.88 549.53 297.24C538.11 298.60 526.99 301.86 516.30 306.10C505.61 310.34 495.41 315.71 485.16 320.91C474.90 326.11 464.65 331.31 454.39 336.51C444.13 341.71 433.88 346.95 424.10 353C414.32 359.05 405.07 365.89 395.97 372.93C386.88 379.96 377.65 386.89 367.55 392.40C357.46 397.91 346.53 401.83 335.36 404.52C324.18 407.20 312.72 408.92 301.22 409.04C289.72 409.16 278.02 408.66 267.13 404.99C256.24 401.32 246.12 394.34 240.70 384.21C235.28 374.09 235.29 361.90 237.09 350.55C238.89 339.19 241.02 327.65 239.21 316.29C237.40 304.94 231.98 294.08 223.29 286.55C214.60 279.02 203.80 274.32 192.88 270.72C181.96 267.12 170.73 264.50 159.87 260.72C157.20 259.79 154.63 258.55 152.03 257.46C149.43 256.37 146.54 257.07 143.96 258.26C138.66 260.69 133.32 263.03 127.93 265.27C117.32 269.69 106.55 273.74 95.79 277.79C85.03 281.84 74.27 285.90 63.67 290.37C58.45 292.58 53.24 294.82 48.16 297.32C42.93 299.90 37.78 303 34.11 307.53C32.33 309.73 31.04 312.33 30.47 315.09C29.91 317.86 30 320.73 30 323.56C30 329.39 30 335.23 30 341.06C30 346.73 30 352.39 30 358.06C30 363.89 29.64 369.76 30.05 375.55Z"/>' +
  '<path fill="#91bc8d" d="M356.71 525.22C354.60 525.66 352.65 526.90 351.61 528.76C350.50 530.78 350.49 533.35 351.58 535.38C352.67 537.41 354.66 538.81 356.41 540.35C358.16 541.89 359.92 543.42 361.69 544.94C368.63 550.93 375.68 556.78 382.82 562.53C389.96 568.28 397.18 573.93 404.46 579.49C411.75 585.05 419.15 590.50 427.20 594.88C443.30 603.63 461.06 609.17 479.15 612.09C497.41 615.04 516.13 615.37 534.42 612.62C552.54 609.89 570.29 603.96 585.86 594.29C601.57 584.54 616.72 573.89 632.41 564.09C663.64 544.59 696.49 527.80 728.02 508.77C731.87 506.45 735.70 504.09 739.53 501.72C741.51 500.49 743.48 499.25 745.46 498C747.43 496.76 749.49 495.40 750.36 493.27C751.17 491.29 750.99 488.94 749.89 487.11C748.70 485.14 746.49 483.90 744.17 483.74C739.55 483.43 734.86 484.09 730.20 484.27C711.72 484.98 693.19 485.17 674.73 484.08C656.43 482.99 638.18 481.09 620.10 478.07C601.86 475.01 583.79 470.97 565.52 468.08C547.42 465.21 528.66 463.33 511.03 468.34C493.23 473.39 477.74 484.19 461.75 493.49C445.91 502.70 428.78 509.70 411.10 514.50C402.25 516.91 393.33 518.98 384.33 520.74C379.75 521.64 375.15 522.40 370.55 523.16C365.94 523.92 361.25 524.27 356.71 525.22Z"/>' +
  "</svg>";

function renderHtml(csrfToken) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Trueground Owner Console</title>
<style>
  :root {
    --paper: #f3f4e3;
    --bg: #fafbf4;
    --surface: #f1f3e5;
    --line: rgba(27, 38, 29, 0.13);
    --line-strong: rgba(27, 38, 29, 0.24);
    --ink: #1b261d;
    --pine: #253628;
    --muted: #566659;
    --sage: #2f5a39;
    --loam: #7b542f;
    --rust: #a84a2a;
    --slate: #3a688c;
    --f-display: Georgia, "Iowan Old Style", "Palatino Linotype", serif;
    --f-sans: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    --f-mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font: 400 14.5px/1.52 var(--f-sans);
    background: var(--paper);
    color: var(--ink);
    -webkit-font-smoothing: antialiased;
  }
  header {
    position: sticky;
    top: 0;
    z-index: 20;
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    padding: 12px 24px;
    border-bottom: 1px solid var(--line);
    background: rgba(250, 251, 244, 0.94);
    backdrop-filter: blur(8px);
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .tg-mark { width: 28px; height: auto; display: block; }
  .brand h1 {
    margin: 0;
    font: 500 19px/1.15 var(--f-display);
    letter-spacing: -0.02em;
    color: var(--ink);
  }
  .brand span {
    font: 400 12px/1 var(--f-mono);
    color: var(--muted);
    padding-left: 8px;
    border-left: 1px solid var(--line);
  }
  .head-actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  .layout {
    display: grid;
    grid-template-columns: 268px minmax(0, 1fr);
    min-height: calc(100vh - 54px);
  }
  aside {
    border-right: 1px solid var(--line);
    padding: 20px 16px;
    background: var(--bg);
  }
  .aside-title {
    font: 500 12px/1.2 var(--f-mono);
    color: var(--muted);
    margin: 0 0 10px 6px;
    display: flex;
    justify-content: space-between;
  }
  main {
    padding: 26px 34px 48px;
    max-width: 1180px;
    width: 100%;
  }
  .proj-btn {
    width: 100%;
    text-align: left;
    background: transparent;
    color: var(--ink);
    border: 1px solid transparent;
    border-radius: 10px;
    padding: 10px 12px;
    margin-bottom: 4px;
    cursor: pointer;
    font: inherit;
    transition: background 120ms ease, border-color 120ms ease;
  }
  .proj-btn:hover { background: var(--surface); }
  .proj-btn.active {
    background: var(--paper);
    border-color: var(--line);
  }
  .proj-head { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; }
  .proj-head strong { font-weight: 600; font-size: 13.5px; word-break: break-word; }
  .proj-rev { font: 400 11.5px/1 var(--f-mono); color: var(--muted); white-space: nowrap; }
  .proj-meta { font: 400 12px/1.35 var(--f-mono); color: var(--muted); margin-top: 3px; }
  .proj-meta .alert-ct { color: var(--rust); font-weight: 600; }

  .banner {
    background: var(--bg);
    border: 1px solid var(--line);
    border-radius: 14px;
    padding: 20px 24px;
    margin-bottom: 18px;
  }
  .banner-top {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: baseline;
    gap: 10px;
    margin-bottom: 10px;
  }
  .banner-top h2 {
    margin: 0;
    font: 400 26px/1.15 var(--f-display);
    letter-spacing: -0.02em;
  }
  .banner-sub {
    font: 400 12.5px/1.5 var(--f-mono);
    color: var(--muted);
    display: flex;
    flex-wrap: wrap;
    gap: 14px;
  }
  .kpi-row {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 14px;
    margin-top: 16px;
    padding-top: 16px;
    border-top: 1px solid var(--line);
  }
  .kpi {
    background: var(--surface);
    border: 1px solid var(--line);
    border-radius: 10px;
    padding: 13px 15px;
  }
  .kpi.is-meter {
    background: rgba(47, 90, 57, 0.06);
    border-color: rgba(47, 90, 57, 0.24);
  }
  .kpi-label { font: 400 11.5px/1.2 var(--f-mono); color: var(--muted); margin-bottom: 6px; }
  .kpi-val { font: 400 26px/1.05 var(--f-display); letter-spacing: -0.02em; color: var(--ink); }
  .kpi-val.rust { color: var(--rust); }
  .kpi-val.sage { color: var(--sage); }
  .kpi-sub { font: 400 11.5px/1.4 var(--f-mono); color: var(--muted); margin-top: 5px; }

  .meter-bar-wrap {
    margin-top: 8px;
    height: 6px;
    border-radius: 999px;
    background: rgba(27, 38, 29, 0.09);
    overflow: hidden;
  }
  .meter-bar-fill {
    height: 100%;
    border-radius: 999px;
    background: var(--sage);
    transition: width 240ms ease;
  }

  .grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 18px;
    margin-bottom: 18px;
  }
  .panel {
    background: var(--bg);
    border: 1px solid var(--line);
    border-radius: 14px;
    padding: 18px 22px;
  }
  .panel.full { margin-bottom: 18px; }
  .panel-head {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: baseline;
    gap: 10px;
    padding-bottom: 12px;
    margin-bottom: 14px;
    border-bottom: 1px solid var(--line);
  }
  .panel-head h3 {
    margin: 0;
    font: 500 18px/1.2 var(--f-display);
    letter-spacing: -0.015em;
  }
  .panel-head .count { font: 400 12px/1 var(--f-mono); color: var(--muted); }
  .filters { display: flex; gap: 6px; flex-wrap: wrap; }
  .filter-btn {
    background: transparent;
    border: 1px solid var(--line);
    border-radius: 7px;
    padding: 4px 10px;
    font: 400 12px/1.2 var(--f-mono);
    color: var(--muted);
    cursor: pointer;
  }
  .filter-btn.active {
    background: var(--ink);
    color: var(--bg);
    border-color: var(--ink);
  }

  .row-item {
    border-top: 1px solid var(--line);
    padding: 12px 0;
  }
  .row-item:first-of-type { border-top: 0; padding-top: 0; }
  .row-item:last-of-type { padding-bottom: 0; }
  .row-top { display: flex; flex-wrap: wrap; align-items: baseline; gap: 8px; }
  .tag {
    font: 500 11.5px/1.2 var(--f-mono);
    padding: 2px 7px;
    border-radius: 5px;
    background: var(--surface);
    color: var(--ink);
    border: 1px solid var(--line);
  }
  .tag.ok { color: var(--sage); border-color: rgba(47, 90, 57, 0.28); background: rgba(47, 90, 57, 0.07); }
  .tag.bad { color: var(--rust); border-color: rgba(168, 74, 42, 0.28); background: rgba(168, 74, 42, 0.07); }
  .tag.warn { color: var(--loam); border-color: rgba(123, 84, 47, 0.28); background: rgba(123, 84, 47, 0.07); }
  .tag.info { color: var(--slate); border-color: rgba(58, 104, 140, 0.28); background: rgba(58, 104, 140, 0.07); }
  .meta { font-size: 13px; color: var(--muted); margin-top: 4px; }
  .mono { font-family: var(--f-mono); font-size: 12px; }
  .small { font-size: 13px; color: var(--muted); }
  code {
    font-family: var(--f-mono);
    font-size: 12px;
    background: var(--surface);
    padding: 1px 5px;
    border-radius: 4px;
    color: var(--ink);
  }

  details.rev-card {
    border-top: 1px solid var(--line);
    padding: 12px 0;
  }
  details.rev-card:first-of-type { border-top: 0; padding-top: 0; }
  details.rev-card summary {
    list-style: none;
    cursor: pointer;
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: baseline;
    gap: 10px;
  }
  details.rev-card summary::-webkit-details-marker { display: none; }
  .rev-body {
    margin-top: 10px;
    padding: 12px 14px;
    border-radius: 9px;
    background: var(--surface);
    border: 1px solid var(--line);
    font-size: 13px;
  }
  .ev-list { margin: 8px 0 0; padding-left: 18px; font-family: var(--f-mono); font-size: 11.8px; color: var(--pine); }
  .ev-list li { margin-bottom: 4px; }

  button.act {
    background: var(--bg);
    color: var(--ink);
    border: 1px solid var(--line-strong);
    padding: 6px 12px;
    border-radius: 8px;
    cursor: pointer;
    font: 500 12.5px/1.2 var(--f-sans);
  }
  button.act:hover { background: var(--surface); }
  button.act.primary {
    background: var(--ink);
    color: var(--bg);
    border-color: var(--ink);
  }
  button.act.primary:hover { background: var(--sage); border-color: var(--sage); }
  .btn-row { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; align-items: center; }
  .inline-note {
    width: 220px;
    padding: 5px 8px;
    border: 1px solid var(--line-strong);
    border-radius: 7px;
    background: var(--bg);
    font: 400 12.5px/1.2 var(--f-sans);
    color: var(--ink);
    margin: 0;
  }
  .toast {
    position: fixed;
    right: 20px;
    bottom: 20px;
    z-index: 40;
    background: var(--ink);
    color: var(--bg);
    padding: 10px 14px;
    border-radius: 9px;
    font: 400 13px/1.3 var(--f-mono);
    display: none;
    max-width: 420px;
  }
  .toast.show { display: block; }
  input, select, textarea {
    width: 100%;
    background: var(--bg);
    color: var(--ink);
    border: 1px solid var(--line-strong);
    border-radius: 8px;
    padding: 8px 10px;
    margin-bottom: 8px;
    font: inherit;
    font-size: 13.5px;
  }
  .form-row { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
  @media (max-width: 1020px) {
    .kpi-row { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .grid { grid-template-columns: 1fr; }
  }
  @media (max-width: 820px) {
    .layout { grid-template-columns: 1fr; }
    aside { border-right: 0; border-bottom: 1px solid var(--line); }
    main { padding: 18px; }
  }
</style>
</head>
<body>
<header>
  <div class="brand">
    ${BRAND_MARK_SVG}
    <h1>Trueground</h1>
    <span>Local Owner Console</span>
  </div>
  <div class="head-actions">
    <button class="act" onclick="runWatch(false)">Check local watches</button>
    <button class="act" onclick="runWatch(true)">Check live watches</button>
    <button class="act primary" onclick="refresh()">Refresh</button>
  </div>
</header>
<div class="layout">
  <aside>
    <div class="aside-title"><span>Projects</span><span id="projCount">0</span></div>
    <div id="projList"></div>
  </aside>
  <main id="content"><div class="small">Loading workspace state...</div></main>
</div>
<div id="toast" class="toast" role="status" aria-live="polite"></div>
<script>
const CSRF = ${JSON.stringify(csrfToken)};
let currentProject = null;
let stateCache = null;
let reviewFilter = 'all';

function showToast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(window.__tgToastTimer);
  window.__tgToastTimer = setTimeout(() => el.classList.remove('show'), 3600);
}

async function api(url, body = null) {
  const opts = body ? { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Trueground-Token': CSRF }, body: JSON.stringify(body) } : {};
  const r = await fetch(url, opts);
  const j = await r.json();
  if (!r.ok) throw new Error(j.message || j.error || 'Request failed');
  return j;
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

async function refresh() {
  try {
    const data = await api('/api/state' + (currentProject ? '?project=' + encodeURIComponent(currentProject) : ''));
    stateCache = data;
    if (!currentProject && data.project) currentProject = data.project.project_id;
    render();
  } catch (e) {
    showToast('Error: ' + e.message);
  }
}

function selectProject(id) { currentProject = id; reviewFilter = 'all'; refresh(); }

async function resolveInbox(id, status, noteElId) {
  const noteInput = noteElId ? document.getElementById(noteElId) : null;
  const note = (noteInput && noteInput.value.trim()) || (status === 'resolved' ? 'Resolved by owner' : 'Dismissed by owner');
  await api('/api/resolve', { project: currentProject, id, status, note });
  showToast('Alert marked ' + status + '.');
  refresh();
}

async function setDecisionStatus(id, status) {
  await api('/api/decision-status', { project: currentProject, id, status });
  showToast('Decision ' + id + ' marked ' + status + '.');
  refresh();
}

async function runWatch(live) {
  if (!currentProject) return;
  try {
    showToast(live ? 'Running live decision watch...' : 'Checking local evidence snapshots...');
    const r = await api('/api/watch', { project: currentProject, live });
    showToast('Checked ' + r.checked + ' decision(s): ' + r.triggered.length + ' triggered, ' + r.candidates.length + ' candidate(s).');
    refresh();
  } catch (e) {
    showToast('Watch error: ' + e.message);
  }
}

async function submitIntent(e) {
  e.preventDefault();
  const f = e.target;
  await api('/api/intent', {
    project: currentProject,
    operation: f.op.value,
    purpose: f.purpose.value,
    purpose_kind: f.kind.value,
    scope: f.scope.value || 'project',
    owner_quote: f.quote.value
  });
  f.reset();
  showToast('Recorded owner intent.');
  refresh();
}

document.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const act = btn.getAttribute('data-act');
  const id = btn.getAttribute('data-id');
  const status = btn.getAttribute('data-status');
  if (act === 'select-project') selectProject(id);
  else if (act === 'resolve-inbox') resolveInbox(id, status, btn.getAttribute('data-note-id'));
  else if (act === 'decision-status') setDecisionStatus(id, status);
  else if (act === 'filter-reviews') { reviewFilter = id; render(); }
});

function render() {
  const projects = stateCache.projects || [];
  document.getElementById('projCount').textContent = String(projects.length);
  const pl = document.getElementById('projList');
  pl.innerHTML = projects.map((p) =>
    '<button class="proj-btn ' + (p.project_id === currentProject ? 'active' : '') + '" data-act="select-project" data-id="' + esc(p.project_id) + '">' +
    '<div class="proj-head"><strong>' + esc(p.project_id) + '</strong><span class="proj-rev">rev ' + p.revision + '</span></div>' +
    '<div class="proj-meta">' +
    (p.open_inbox ? '<span class="alert-ct">' + p.open_inbox + ' open</span>' : 'clean') +
    (p.failed_checks ? ' · ' + p.failed_checks + ' failed' : '') +
    (p.reconsider_decisions ? ' · ' + p.reconsider_decisions + ' reconsider' : '') +
    '</div></button>'
  ).join('') || '<div class="small" style="padding:6px;">No projects yet.</div>';

  const cfg = stateCache.config || {};
  const ls = stateCache.landscape || {};
  const revLabel = (Array.isArray(cfg.overseers) && cfg.overseers.length > 0)
    ? cfg.overseers.map((o) => o.provider + (o.model ? ':' + o.model : '')).join(' + ') + ' (' + (cfg.overseer_strategy || 'all') + ')'
    : (cfg.reviewer?.provider || 'codex') + (cfg.reviewer?.model ? ':' + cfg.reviewer.model : '');
  const verLabel = cfg.verifier?.enabled === false || cfg.verifier?.provider === 'none'
    ? 'disabled'
    : (cfg.verifier?.provider || 'claude') + (cfg.verifier?.model ? ':' + cfg.verifier.model : '');

  const proj = stateCache.project;
  const main = document.getElementById('content');
  if (!proj) {
    main.innerHTML =
      '<div class="banner"><h2>No project recorded yet</h2>' +
      '<p class="small">Run <code>trueground setup</code> or <code>trueground review</code> inside any repository. Active oversight: reviewer <code>' + esc(revLabel) + '</code>, verifier <code>' + esc(verLabel) + '</code>.</p></div>';
    return;
  }

  const openInbox = (proj.inbox || []).filter((i) => i.status === 'open');
  const activeAxioms = (proj.ontology?.axioms || []).filter((a) => a.status === 'active');
  const obsoleteAxioms = (proj.ontology?.axioms || []).filter((a) => a.status === 'obsolete');
  const hyps = proj.ontology?.hypotheses || [];
  const decs = proj.ontology?.decisions || [];
  const checks = proj.checks || [];
  const failedChecks = checks.filter((c) => c.status === 'failed');
  const notes = proj.research_notes || [];
  const allReviews = [...(proj.reviews || [])].reverse();
  const blockedCount = allReviews.filter((r) => r.route === 'nudge_issued' || r.verifier_missed_substantiated).length;
  const silentCount = allReviews.filter((r) => r.route === 'closed_silent' || r.route === 'audit_only').length;
  const retractedCount = allReviews.filter((r) => r.route === 'retracted_by_verifier' || r.route === 'retracted_by_reviewer').length;

  const usage = proj.usage_totals || { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, provider_cost_usd: 0, calls: 0 };
  const cost = Number(usage.provider_cost_usd ?? usage.claude_cost_usd ?? 0);
  const savings = proj.savings_totals || { landscape_lookups: 0, landscape_cards_used: 0, local_hits: 0, hosted_hits: 0, est_web_searches_avoided: 0, est_tokens_saved: 0, est_latency_saved_ms: 0 };
  const totalTok = (usage.input_tokens || 0) + (usage.output_tokens || 0);
  const savedTok = savings.est_tokens_saved || 0;
  const meterPct = savedTok > 0 ? Math.min(100, Math.round((savedTok / Math.max(savedTok + totalTok, 1)) * 100)) : 0;
  const landscapeModeLabel = ls.enabled
    ? (ls.ready ? 'Hosted landscape active' : 'Hosted enabled (key missing)')
    : (ls.local_evidence_dir ? 'Local snapshots' : 'Local BYOK only');

  const filteredReviews = allReviews.filter((r) => {
    if (reviewFilter === 'blocked') return r.route === 'nudge_issued' || r.verifier_missed_substantiated;
    if (reviewFilter === 'silent') return r.route === 'closed_silent' || r.route === 'audit_only';
    if (reviewFilter === 'other') return r.route !== 'nudge_issued' && r.route !== 'closed_silent' && r.route !== 'audit_only';
    return true;
  }).slice(0, 15);

  main.innerHTML =
    '<div class="banner">' +
      '<div class="banner-top"><h2>' + esc(proj.project_id) + '</h2><span class="mono">rev ' + proj.revision + ' · ' + esc(landscapeModeLabel) + '</span></div>' +
      '<div class="banner-sub">' +
        '<span>Workspace: <code>' + esc(proj.workspace || 'none') + '</code></span>' +
        '<span>Reviewer: <code>' + esc(revLabel) + '</code></span>' +
        '<span>Verifier: <code>' + esc(verLabel) + '</code></span>' +
      '</div>' +
      '<div class="kpi-row">' +
        '<div class="kpi">' +
          '<div class="kpi-label">Verified catches / silent</div>' +
          '<div class="kpi-val ' + (blockedCount > 0 ? 'rust' : 'sage') + '">' + blockedCount + ' / ' + silentCount + '</div>' +
          '<div class="kpi-sub">' + allReviews.length + ' total review(s) · ' + retractedCount + ' retracted</div>' +
        '</div>' +
        '<div class="kpi">' +
          '<div class="kpi-label">Open alerts & failed checks</div>' +
          '<div class="kpi-val ' + ((openInbox.length + failedChecks.length) > 0 ? 'rust' : 'sage') + '">' + openInbox.length + ' / ' + failedChecks.length + '</div>' +
          '<div class="kpi-sub">' + activeAxioms.length + ' axioms · ' + decs.length + ' decisions</div>' +
        '</div>' +
        '<div class="kpi">' +
          '<div class="kpi-label">Oversight tokens (BYOK)</div>' +
          '<div class="kpi-val">' + Math.round(totalTok / 1000).toLocaleString() + 'k</div>' +
          '<div class="kpi-sub">' + (usage.input_tokens || 0).toLocaleString() + ' in (' + (usage.cached_input_tokens || 0).toLocaleString() + ' cached)' + (cost ? ' · $' + cost.toFixed(4) : '') + '</div>' +
        '</div>' +
        '<div class="kpi is-meter" title="' + esc(savings.basis || ${JSON.stringify(SAVINGS_MODEL.basis)}) + '">' +
          '<div class="kpi-label">Token-savings meter (est.)</div>' +
          '<div class="kpi-val sage">' + (savedTok >= 1000 ? (savedTok / 1000).toFixed(1) + 'k' : savedTok) + '</div>' +
          '<div class="kpi-sub">' + (savings.landscape_cards_used || 0) + ' landscape cards · ~' + (savings.est_web_searches_avoided || 0) + ' searches avoided</div>' +
          '<div class="meter-bar-wrap"><div class="meter-bar-fill" style="width:' + meterPct + '%"></div></div>' +
        '</div>' +
      '</div>' +
    '</div>' +

    '<div class="grid">' +
      '<div class="panel"><div class="panel-head"><h3>Owner inbox</h3><span class="count">' + openInbox.length + ' open</span></div>' +
        (openInbox.length === 0 ? '<div class="small">No unresolved challenges or watch alerts.</div>' : openInbox.map((i, idx) => {
          const noteId = 'note-' + idx;
          return '<div class="row-item">' +
            '<div class="row-top"><span class="tag ' + (i.kind === 'decision_watch' || i.kind === 'watch_candidate' ? 'warn' : 'bad') + '">' + esc(i.kind) + '</span><strong>' + esc(i.title) + '</strong></div>' +
            '<div class="meta">' + esc(i.summary) + '</div>' +
            (i.anchor ? '<div class="meta mono">Anchor: <code>' + esc(i.anchor) + '</code></div>' : '') +
            (i.next_check ? '<div class="meta">Next check: ' + esc(i.next_check) + '</div>' : '') +
            '<div class="btn-row">' +
              '<input id="' + noteId + '" class="inline-note" placeholder="Optional owner note..." />' +
              '<button class="act primary" data-act="resolve-inbox" data-id="' + esc(i.id) + '" data-status="resolved" data-note-id="' + noteId + '">Resolve</button>' +
              '<button class="act" data-act="resolve-inbox" data-id="' + esc(i.id) + '" data-status="withdrawn" data-note-id="' + noteId + '">Dismiss</button>' +
            '</div></div>';
        }).join('')) +
      '</div>' +
      '<div class="panel"><div class="panel-head"><h3>Living decisions</h3><span class="count">' + decs.length + ' tracked</span></div>' +
        (decs.length === 0 ? '<div class="small">No tracked decisions yet.</div>' : decs.map((d) => {
          const cls = d.status === 'reconsider' ? 'warn' : (d.status === 'active' || d.status === 'reaffirmed' ? 'ok' : 'info');
          return '<div class="row-item">' +
            '<div class="row-top"><span class="tag ' + cls + '">' + esc(d.status) + '</span><strong>' + esc(d.title) + '</strong> <span class="mono">' + esc(d.id) + '</span></div>' +
            '<div class="meta">Choice: ' + esc(d.choice) + '</div>' +
            '<div class="meta">Reconsider if: ' + esc(d.would_reconsider_if || 'not set') + ' · Premises: <code>' + esc((d.premise_ids || []).join(', ') || 'none') + '</code></div>' +
            '<div class="btn-row">' +
              (d.status === 'draft' ? '<button class="act primary" data-act="decision-status" data-id="' + esc(d.id) + '" data-status="active">Approve</button>' : '') +
              (d.status === 'reconsider' ? '<button class="act primary" data-act="decision-status" data-id="' + esc(d.id) + '" data-status="reaffirmed">Reaffirm</button><button class="act" data-act="decision-status" data-id="' + esc(d.id) + '" data-status="changed">Mark changed</button>' : '') +
            '</div></div>';
        }).join('')) +
      '</div>' +
    '</div>' +

    '<div class="panel full">' +
      '<div class="panel-head">' +
        '<h3>Review timeline</h3>' +
        '<div class="filters">' +
          '<button class="filter-btn ' + (reviewFilter === 'all' ? 'active' : '') + '" data-act="filter-reviews" data-id="all">All (' + allReviews.length + ')</button>' +
          '<button class="filter-btn ' + (reviewFilter === 'blocked' ? 'active' : '') + '" data-act="filter-reviews" data-id="blocked">Blocked (' + blockedCount + ')</button>' +
          '<button class="filter-btn ' + (reviewFilter === 'silent' ? 'active' : '') + '" data-act="filter-reviews" data-id="silent">Silent (' + silentCount + ')</button>' +
          '<button class="filter-btn ' + (reviewFilter === 'other' ? 'active' : '') + '" data-act="filter-reviews" data-id="other">Other</button>' +
        '</div>' +
      '</div>' +
      (filteredReviews.length === 0 ? '<div class="small">No reviews match this filter.</div>' : filteredReviews.map((r) => {
        const cls = (r.route === 'nudge_issued' || r.verifier_missed_substantiated) ? 'bad' : (r.route === 'closed_silent' ? 'ok' : 'warn');
        const ev = [...(r.objection?.evidence || []), ...(r.verifier_result?.verified_evidence || [])].slice(0, 4);
        const lCardNote = r.landscape && r.landscape.cards_used > 0
          ? ' · ' + r.landscape.cards_used + ' landscape cards (~' + (r.landscape.savings?.est_tokens_saved || 0).toLocaleString() + ' tok saved)'
          : '';
        return '<details class="rev-card"' + (r.route === 'nudge_issued' ? ' open' : '') + '>' +
          '<summary>' +
            '<div class="row-top"><span class="tag ' + cls + '">' + esc(r.route) + '</span><strong>rev ' + r.revision + '</strong><span class="mono">' + esc(r.phase || 'deciding') + '</span></div>' +
            '<div class="mono">' + esc(r.reviewer) + (r.verifier ? ' + ' + esc(r.verifier) : '') + ' · ' + Math.round((r.elapsed_ms || 0) / 100) / 10 + 's' + esc(lCardNote) + '</div>' +
          '</summary>' +
          '<div class="rev-body">' +
            '<div><strong>Summary:</strong> ' + esc(r.summary || r.route_reason) + '</div>' +
            (r.objection?.reason ? '<div style="margin-top:6px;"><strong>Required fix (' + esc(r.objection.category) + '):</strong> ' + esc(r.objection.reason) + '</div>' : '') +
            (r.objection?.anchor ? '<div class="mono" style="margin-top:4px;">Anchor: <code>' + esc(r.objection.anchor) + '</code></div>' : '') +
            (r.verifier_result?.relation ? '<div class="meta">Verifier (' + esc(r.verifier_result.relation) + '): ' + esc(r.verifier_result.reason) + '</div>' : '') +
            (r.verifier_error ? '<div class="meta" style="color:var(--rust);">Verifier error: ' + esc(r.verifier_error.code + ': ' + r.verifier_error.message) + '</div>' : '') +
            (ev.length > 0 ? '<ul class="ev-list">' + ev.map((e) => '<li><code>' + esc(e.locator) + '</code>: "' + esc(String(e.quote || '').slice(0, 180)) + '"</li>').join('') + '</ul>' : '') +
          '</div>' +
        '</details>';
      }).join('')) +
    '</div>' +

    '<div class="grid">' +
      '<div class="panel"><div class="panel-head"><h3>Verified axioms & checks</h3><span class="count">' + activeAxioms.length + ' active / ' + checks.length + ' checks</span></div>' +
        activeAxioms.map((a) => '<div class="row-item"><div class="row-top"><span class="tag ok">axiom</span><strong>' + esc(a.subject) + '</strong> <span class="mono">' + esc(a.id) + ' · ' + a.independent_source_count + ' src</span></div><div class="meta">' + esc(a.statement) + '</div></div>').join('') +
        obsoleteAxioms.map((a) => '<div class="row-item"><div class="row-top"><span class="tag bad">obsolete</span><strong>' + esc(a.subject) + '</strong></div><div class="meta">Old: ' + esc(a.statement) + ' · Why: ' + esc(a.obsolete_reason) + '</div></div>').join('') +
        checks.map((c) => '<div class="row-item"><div class="row-top"><span class="tag ' + (c.status === 'failed' ? 'bad' : c.status === 'passed' ? 'ok' : 'warn') + '">' + esc(c.status) + '</span><strong>' + esc(c.check_id) + '</strong></div><div class="meta">' + esc(c.observed || c.criterion) + '</div></div>').join('') +
        hyps.map((h) => '<div class="row-item"><div class="row-top"><span class="tag ' + (h.status === 'falsified' ? 'bad' : h.status === 'confirmed' ? 'ok' : 'info') + '">' + esc(h.status) + '</span><strong>' + esc(h.subject) + '</strong></div><div class="meta">' + esc(h.statement) + '</div></div>').join('') +
        (!activeAxioms.length && !obsoleteAxioms.length && !checks.length && !hyps.length ? '<div class="small">No axioms, hypotheses, or checks recorded yet.</div>' : '') +
      '</div>' +
      '<div class="panel"><div class="panel-head"><h3>Owner intent ledger</h3><span class="count">' + (proj.intent?.active_purposes || []).length + ' active</span></div>' +
        (proj.intent?.active_purposes || []).map((p) => '<div class="row-item"><div class="row-top"><span class="tag ok">' + esc(p.purpose_kind) + '</span><strong>' + esc(p.purpose) + '</strong> <span class="mono">' + esc(p.scope) + '</span></div><div class="meta">"' + esc(p.owner_quote) + '"</div></div>').join('') +
        (proj.intent?.scoped_exceptions || []).map((ex) => '<div class="row-item"><div class="row-top"><span class="tag warn">exception</span><strong>' + esc(ex.purpose) + '</strong></div><div class="meta">"' + esc(ex.owner_quote) + '"</div></div>').join('') +
        (notes.length > 0 ? '<div class="row-item"><div class="mono" style="margin-bottom:6px;">Saved research notes (' + notes.length + ')</div>' + notes.slice(-3).reverse().map((n) => '<div class="meta"><strong>' + esc(n.title) + '</strong> · <code>' + esc(n.path) + '</code></div>').join('') + '</div>' : '') +
        '<form onsubmit="submitIntent(event)" style="margin-top:14px;padding-top:14px;border-top:1px solid var(--line);">' +
          '<div class="form-row">' +
            '<select name="op"><option value="establish">establish</option><option value="add_purpose">add_purpose</option><option value="pivot">pivot</option><option value="temp_exception">temp_exception</option><option value="revoke_purpose">revoke_purpose</option></select>' +
            '<select name="kind"><option value="research">research</option><option value="solve_quickly">solve_quickly</option><option value="learn_by_building">learn_by_building</option><option value="have_fun">have_fun</option><option value="explore">explore</option><option value="distribute_freely">distribute_freely</option><option value="sell">sell</option><option value="custom">custom</option></select>' +
          '</div>' +
          '<div class="form-row">' +
            '<input name="purpose" placeholder="Purpose name (e.g. accuracy)" required />' +
            '<input name="scope" placeholder="Scope (default: project)" />' +
          '</div>' +
          '<textarea name="quote" rows="2" placeholder="Your exact words..." required></textarea>' +
          '<button class="act primary" type="submit">Record owner intent</button>' +
        '</form>' +
      '</div>' +
    '</div>';
}

refresh();
</script>
</body>
</html>`;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 512 * 1024) reject(new Error("Payload too large"));
    });
    req.on("end", () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

export function createUiServer({ stateDir }) {
  const csrfToken = crypto.randomBytes(24).toString("hex");
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const sendJson = (status, data) => {
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify(data));
    };

    try {
      if (req.method === "GET" && url.pathname === "/") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        res.end(renderHtml(csrfToken));
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/state") {
        const cfg = loadConfig(stateDir);
        const projects = listProjects(stateDir);
        const reqProj = url.searchParams.get("project") || (cfg.default_project && cfg.default_project !== "default" ? cfg.default_project : null) || projects[0]?.project_id || null;
        const project = reqProj ? loadProject(stateDir, reqProj) : null;
        const lEp = resolveLandscapeEndpoint({ apiUrl: cfg.landscape?.api_url, apiKeyEnv: cfg.landscape?.api_key_env });
        sendJson(200, {
          projects,
          project,
          config: cfg,
          landscape: {
            enabled: cfg.landscape?.enabled === true,
            api_url: lEp.apiUrl,
            ready: cfg.landscape?.enabled === true && lEp.ready,
            local_evidence_dir: cfg.evidence_dir || null
          }
        });
        return;
      }
      if (req.method === "POST") {
        if (req.headers["x-trueground-token"] !== csrfToken) {
          sendJson(403, { error: "CSRF_FORBIDDEN", message: "Missing or invalid X-Trueground-Token header." });
          return;
        }
        const body = await readJsonBody(req);
        const projectId = body.project || loadConfig(stateDir).default_project || "default";

        if (url.pathname === "/api/resolve") {
          const nextStatus = body.status || "resolved";
          if (!["resolved", "withdrawn", "open"].includes(nextStatus)) {
            throw new Error(`Invalid inbox status "${nextStatus}"`);
          }
          const { result } = mutateProject(stateDir, projectId, (doc) => {
            const item = doc.inbox.find((i) => i.id === body.id);
            if (!item) throw new Error("Inbox item not found");
            item.status = nextStatus;
            item.closed_at = nextStatus === "open" ? null : nowIso();
            item.resolution_note = body.note || "";
            return item;
          });
          sendJson(200, { ok: true, item: result });
          return;
        }
        if (url.pathname === "/api/decision-status") {
          const nextStatus = body.status || "active";
          if (!DECISION_STATUSES.has(nextStatus)) {
            throw new Error(`Invalid decision status "${nextStatus}"`);
          }
          const { result } = mutateProject(stateDir, projectId, (doc) => {
            const dec = doc.ontology.decisions.find((d) => d.id === body.id);
            if (!dec) throw new Error("Decision not found");
            const ts = nowIso();
            dec.status = nextStatus;
            if (nextStatus !== "draft") {
              dec.owner_approved = true;
              if (!dec.approved_at) dec.approved_at = ts;
            }
            dec.updated_at = ts;
            dec.history.push({ action: "owner_ui_update", status: dec.status, at: ts });
            return dec;
          });
          sendJson(200, { ok: true, decision: result });
          return;
        }
        if (url.pathname === "/api/intent") {
          const { result } = mutateProject(stateDir, projectId, (doc) =>
            recordOwnerIntentEvent(doc, {
              operation: body.operation || "establish",
              purpose: body.purpose,
              purposeKind: body.purpose_kind || "custom",
              ownerQuote: body.owner_quote,
              scope: body.scope || "project",
              speaker: "owner"
            })
          );
          sendJson(200, { ok: true, ...result });
          return;
        }
        if (url.pathname === "/api/watch") {
          const summary = runDecisionWatches({ stateDir, projectId, live: Boolean(body.live), notify: false });
          sendJson(200, summary);
          return;
        }
        if (url.pathname === "/api/axiom") {
          const { result } = mutateProject(stateDir, projectId, (doc) =>
            body.retire_id
              ? retireAxiom(doc, { id: body.retire_id, reason: body.reason, replacementStatement: body.replacement, verifiedBy: "owner" })
              : upsertAxiom(doc, { statement: body.statement, subject: body.subject, scope: body.scope || "project", verifiedBy: "owner" })
          );
          sendJson(200, { ok: true, ...result });
          return;
        }
        if (url.pathname === "/api/hypothesis") {
          const { result } = mutateProject(stateDir, projectId, (doc) =>
            upsertHypothesis(doc, {
              id: body.id || null,
              statement: body.statement,
              subject: body.subject,
              status: body.status || "open",
              confirmIf: body.confirm_if || "",
              falsifyIf: body.falsify_if || "",
              testCriteria: body.test_criteria || "",
              by: "owner"
            })
          );
          sendJson(200, { ok: true, ...result });
          return;
        }
        if (url.pathname === "/api/decision") {
          const { result } = mutateProject(stateDir, projectId, (doc) =>
            recordLivingDecision(doc, {
              id: body.id || null,
              title: body.title,
              goal: body.goal,
              choice: body.choice,
              premiseIds: body.premise_ids || [],
              supportRule: body.support_rule || "all_required",
              wouldReconsiderIf: body.would_reconsider_if || "",
              ownerApproved: true
            })
          );
          sendJson(200, { ok: true, decision: result });
          return;
        }
      }
      sendJson(404, { error: "NOT_FOUND" });
    } catch (err) {
      sendJson(400, { error: err.code || "BAD_REQUEST", message: err.message });
    }
  });
  return { server, csrfToken };
}

export function startUiServer({ stateDir, port = 4318 }) {
  const { server, csrfToken } = createUiServer({ stateDir });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, csrfToken, port: addr.port, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}
