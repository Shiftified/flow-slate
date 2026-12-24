import { isRecord } from '../../../core/definition.js';
import type { ChangeKind, GraphNode } from '../../../core/graph.js';

// Microsoft Fluent UI System Icons (MIT), 20px vectors from the installed Fluent UI bundle.
const paths = {
  flash:
    'M7.21 2c-.47 0-.89.31-1.02.77l-2.25 7.87c-.2.68.32 1.36 1.02 1.36h1.27l-1.17 4.68c-.26 1.05 1.04 1.78 1.8 1l8.67-8.86c.65-.68.19-1.82-.76-1.82H12.2l1.26-3.6c.23-.69-.28-1.4-1-1.4z', // Flash20Filled
  calendar:
    'M17 5.5A2.5 2.5 0 0 0 14.5 3h-9A2.5 2.5 0 0 0 3 5.5v9A2.5 2.5 0 0 0 5.5 17h4.1q-.24-.48-.4-1H5.5A1.5 1.5 0 0 1 4 14.5V7h12v2.2q.52.16 1 .4zM5.5 4h9c.83 0 1.5.67 1.5 1.5V6H4v-.5C4 4.67 4.67 4 5.5 4m9 15a4.5 4.5 0 1 0 0-9 4.5 4.5 0 0 0 0 9m-.5-6.5a.5.5 0 0 1 1 0V14h1a.5.5 0 0 1 0 1h-1.5a.5.5 0 0 1-.5-.5z', // CalendarClock20Regular
  cursor:
    'M5 3.06a1 1 0 0 1 1.64-.77l11 9.06a1 1 0 0 1-.63 1.77h-5.6c-.43 0-.85.19-1.13.52L6.76 17.7A1 1 0 0 1 5 17.06zm12 9.06L6 3.06v14l3.52-4.08a2.5 2.5 0 0 1 1.9-.86z', // Cursor20Regular
  branch:
    'M9 5a3 3 0 1 0-3.5 2.96v4.08a3 3 0 1 0 1 0V11H12a2.5 2.5 0 0 0 2.5-2.5v-.54a3 3 0 1 0-1 0v.54c0 .83-.67 1.5-1.5 1.5H6.5V7.96A3 3 0 0 0 9 5M6 7a2 2 0 1 1 0-4 2 2 0 0 1 0 4m0 10a2 2 0 1 1 0-4 2 2 0 0 1 0 4M16 5a2 2 0 1 1-4 0 2 2 0 0 1 4 0', // BranchFork20Regular
  split:
    'M10 3c.28 0 .5.22.5.5V8H13a2 2 0 0 1 2 2v5.3l1.65-1.65a.5.5 0 0 1 .7.7l-2.5 2.5a.5.5 0 0 1-.7 0l-2.5-2.5a.5.5 0 0 1 .7-.7L14 15.29V10a1 1 0 0 0-1-1H7a1 1 0 0 0-1 1v5.3l1.65-1.65a.5.5 0 0 1 .7.7l-2.5 2.5a.5.5 0 0 1-.7 0l-2.5-2.5a.5.5 0 0 1 .7-.7L5 15.29V10c0-1.1.9-2 2-2h2.5V3.5c0-.28.22-.5.5-.5', // ArrowSplit20Regular
  scope:
    'M13.58 2.38a3 3 0 0 0-2.16 0L7.96 3.71A1.5 1.5 0 0 0 7 5.11v1.1a4 4 0 0 1 1 0v-1.1c0-.2.13-.4.32-.47l3.46-1.33a2 2 0 0 1 1.44 0l3.46 1.33q.31.14.32.47v7.78c0 .2-.13.4-.32.47L14 14.39v.5q0 .3-.07.6l3.1-1.2c.59-.22.97-.78.97-1.4V5.11a1.5 1.5 0 0 0-.96-1.4zm2.51 2.92a.5.5 0 0 0-.64-.3l-2.77 1.07a.5.5 0 0 1-.36 0L9.55 5.01a.5.5 0 1 0-.35.93l2.76 1.07q.54.2 1.08 0l2.76-1.07a.5.5 0 0 0 .3-.64m-5 5a.5.5 0 0 0-.64-.3L7.5 11.15l-2.95-1.13a.5.5 0 0 0-.35.93L7 12.02v2.49a.5.5 0 1 0 1 0v-2.49l2.8-1.08a.5.5 0 0 0 .3-.64M8.58 7.38a3 3 0 0 0-2.16 0L2.96 8.71a1.5 1.5 0 0 0-.96 1.4v4.78c0 .62.38 1.18.96 1.4l3.46 1.33a3 3 0 0 0 2.16 0l3.46-1.33c.58-.22.96-.78.96-1.4v-4.78a1.5 1.5 0 0 0-.96-1.4zm-1.8.93a2 2 0 0 1 1.44 0l3.46 1.33q.31.14.32.47v4.78c0 .2-.13.4-.32.47l-3.46 1.33a2 2 0 0 1-1.44 0l-3.46-1.33a.5.5 0 0 1-.32-.47v-4.78c0-.2.13-.4.32-.47z', // BoxMultiple20Regular
  repeat:
    'M16.5 6.67a.5.5 0 0 1 .3.1l.08.07.01.02A5 5 0 0 1 13.22 15L13 15H6.7l1.65 1.65c.18.17.2.44.06.63l-.06.07a.5.5 0 0 1-.63.06l-.07-.06-2.5-2.5a.5.5 0 0 1-.06-.63l.06-.07 2.5-2.5a.5.5 0 0 1 .76.63l-.06.07L6.72 14h.14L7 14h6a4 4 0 0 0 3.11-6.52.5.5 0 0 1 .39-.81m-4.85-4.02a.5.5 0 0 1 .63-.06l.07.06 2.5 2.5.06.07a.5.5 0 0 1 0 .56l-.06.07-2.5 2.5-.07.06a.5.5 0 0 1-.56 0l-.07-.06-.06-.07a.5.5 0 0 1 0-.56l.06-.07L13.28 6h-.14L13 6H7a4 4 0 0 0-3.1 6.52q.1.14.1.31a.5.5 0 0 1-.9.3A4.99 4.99 0 0 1 6.77 5h6.52l-1.65-1.65-.06-.07a.5.5 0 0 1 .06-.63', // ArrowRepeatAll20Regular
  until:
    'M4 10a6 6 0 0 1 10.47-4H12.5a.5.5 0 0 0 0 1h3a.5.5 0 0 0 .5-.5v-3a.5.5 0 0 0-1 0v1.6a7 7 0 1 0 1.98 4.36.5.5 0 1 0-1 .08L16 10a6 6 0 0 1-12 0', // ArrowClockwise20Regular
  clock:
    'M10 2a8 8 0 1 1 0 16 8 8 0 0 1 0-16m0 1a7 7 0 1 0 0 14 7 7 0 0 0 0-14m-.5 2a.5.5 0 0 1 .5.41V10h2.5a.5.5 0 0 1 .09 1H9.5a.5.5 0 0 1-.5-.41V5.5c0-.28.22-.5.5-.5', // Clock20Regular
  flow: 'M15 5a2 2 0 1 0 0 4 2 2 0 0 0 0-4m-2.96 1.5a3 3 0 1 1 0 1H12c-.83 0-1.5.67-1.5 1.5v2A2.5 2.5 0 0 1 8 13.5h-.04a3 3 0 1 1 0-1H8c.83 0 1.5-.67 1.5-1.5V9A2.5 2.5 0 0 1 12 6.5zM5 11a2 2 0 1 0 0 4 2 2 0 0 0 0-4', // Flow20Regular
  code: 'M12.64 1.02a.5.5 0 0 1 .34.62l-5 17a.5.5 0 0 1-.96-.28l5-17a.5.5 0 0 1 .62-.34M5.13 5.17a.5.5 0 0 1 .74.66L2.17 10l3.7 4.17a.5.5 0 0 1-.74.66l-4-4.5a.5.5 0 0 1 0-.66zm9.04-.04a.5.5 0 0 1 .7.04l4 4.5a.5.5 0 0 1 0 .66l-4 4.5a.5.5 0 0 1-.74-.66l3.7-4.17-3.7-4.17a.5.5 0 0 1 .04-.7', // Code20Regular
  braces:
    'M6.5 3A2.5 2.5 0 0 0 4 5.5v2.88c0 .5-.28.95-.72 1.17a.5.5 0 0 0 0 .9c.44.22.72.68.72 1.17v2.88A2.5 2.5 0 0 0 6.5 17a.5.5 0 0 0 0-1A1.5 1.5 0 0 1 5 14.5v-2.88c0-.62-.24-1.2-.66-1.62.42-.42.66-1 .66-1.62V5.5C5 4.67 5.67 4 6.5 4a.5.5 0 0 0 0-1m7 0A2.5 2.5 0 0 1 16 5.5v2.88c0 .5.28.95.72 1.17a.5.5 0 0 1 0 .9 1.3 1.3 0 0 0-.72 1.17v2.88a2.5 2.5 0 0 1-2.5 2.5.5.5 0 0 1 0-1c.83 0 1.5-.67 1.5-1.5v-2.88c0-.62.24-1.2.66-1.62A2.3 2.3 0 0 1 15 8.38V5.5c0-.83-.67-1.5-1.5-1.5a.5.5 0 0 1 0-1', // Braces20Regular
  variable:
    'M5.5 3A2.5 2.5 0 0 0 3 5.5v2.88c0 .5-.28.95-.72 1.17a.5.5 0 0 0 0 .9c.44.22.72.68.72 1.17v2.88A2.5 2.5 0 0 0 5.5 17a.5.5 0 0 0 0-1A1.5 1.5 0 0 1 4 14.5v-2.88c0-.62-.24-1.2-.66-1.62.42-.42.66-1 .66-1.62V5.5C4 4.67 4.67 4 5.5 4a.5.5 0 0 0 0-1m9 0A2.5 2.5 0 0 1 17 5.5v2.88c0 .5.28.95.72 1.17a.5.5 0 0 1 0 .9 1.3 1.3 0 0 0-.72 1.17v2.88a2.5 2.5 0 0 1-2.5 2.5.5.5 0 0 1 0-1c.83 0 1.5-.67 1.5-1.5v-2.88c0-.62.24-1.2.66-1.62A2.3 2.3 0 0 1 16 8.38V5.5c0-.83-.67-1.5-1.5-1.5a.5.5 0 0 1 0-1M7.9 6.2a.5.5 0 0 0-.8.6L9.38 10l-2.3 3.2a.5.5 0 0 0 .82.6L10 10.85l2.1 2.93a.5.5 0 0 0 .8-.58L10.62 10l2.3-3.2a.5.5 0 1 0-.82-.6L10 9.15z', // BracesVariable20Regular
  filter:
    'M7.5 13h5a.5.5 0 0 1 .09 1H7.5a.5.5 0 0 1-.09-1zh5zm-2-4h9a.5.5 0 0 1 .09 1H5.5a.5.5 0 0 1-.09-1zh9zm-2-4h13a.5.5 0 0 1 .09 1H3.5a.5.5 0 0 1-.09-1zh13z', // Filter20Regular
  globe:
    'M10 18a8 8 0 1 0 0-16 8 8 0 0 0 0 16m0-15c.66 0 1.4.59 2.02 1.9q.33.71.56 1.6H7.42q.23-.89.56-1.6C8.59 3.6 9.34 3 10 3M7.07 4.49q-.4.9-.68 2.01H3.94A7 7 0 0 1 7.7 3.38q-.36.5-.64 1.1M6.2 7.5a16 16 0 0 0 0 5H3.46a7 7 0 0 1 0-5zm.2 6q.26 1.12.68 2.01.28.61.64 1.1a7 7 0 0 1-3.77-3.11zm1.03 0h5.16a9 9 0 0 1-.56 1.6C11.41 16.4 10.66 17 10 17s-1.4-.59-2.02-1.9q-.33-.71-.56-1.6m5.37-1H7.21a15 15 0 0 1 0-5h5.58a15 15 0 0 1 0 5m.82 1h2.45a7 7 0 0 1-3.77 3.12q.36-.5.64-1.1.4-.9.68-2.02m2.93-1h-2.73a16 16 0 0 0 0-5h2.73a7 7 0 0 1 0 5m-4.25-9.12a7 7 0 0 1 3.77 3.12h-2.45a11 11 0 0 0-.68-2.01q-.28-.61-.64-1.1', // Globe20Regular
  plug: 'M17.85 2.85a.5.5 0 0 0-.7-.7L14.48 4.8a4.04 4.04 0 0 0-5.33.34l-.3.3a1.5 1.5 0 0 0 0 2.1l3.6 3.6c.58.59 1.52.59 2.1 0l.3-.3a4.04 4.04 0 0 0 .34-5.33zm-4 7.6c-.2.19-.5.19-.7 0l-3.6-3.6c-.19-.2-.19-.5 0-.7l.3-.3a3.04 3.04 0 0 1 4.3 4.3zm-6.3-1.6a1.5 1.5 0 0 0-2.1 0l-.3.3a4.04 4.04 0 0 0-.34 5.33l-2.66 2.67a.5.5 0 0 0 .7.7l2.67-2.66a4.04 4.04 0 0 0 5.33-.34l.3-.3c.59-.58.59-1.52 0-2.1zm-1.4.7c.2-.19.5-.19.7 0l3.6 3.6c.19.2.19.5 0 .7l-.3.3a3.04 3.04 0 1 1-4.3-4.3z', // PlugConnected20Regular
  cloud:
    'M10 4c2.82 0 4.41 1.92 4.65 4.25h.07A3.33 3.33 0 0 1 18 11.62 3.33 3.33 0 0 1 14.72 15H5.28A3.33 3.33 0 0 1 2 11.62c0-1.8 1.37-3.27 3.1-3.37h.25C5.6 5.9 7.18 4 10 4m0 1C7.89 5 6.55 6.32 6.35 8.35a1 1 0 0 1-1 .9h-.07A2.33 2.33 0 0 0 3 11.62 2.33 2.33 0 0 0 5.28 14h9.44A2.33 2.33 0 0 0 17 11.62a2.33 2.33 0 0 0-2.28-2.37h-.07a1 1 0 0 1-1-.9C13.45 6.32 12.11 5 10 5', // Cloud20Regular
  mail: 'M15.5 4A2.5 2.5 0 0 1 18 6.5v8a2.5 2.5 0 0 1-2.5 2.5h-11A2.5 2.5 0 0 1 2 14.5v-8A2.5 2.5 0 0 1 4.5 4zM17 7.96l-6.75 3.97a.5.5 0 0 1-.42.04l-.08-.04L3 7.96v6.54c0 .83.67 1.5 1.5 1.5h11c.83 0 1.5-.67 1.5-1.5zM15.5 5h-11C3.67 5 3 5.67 3 6.5v.3l7 4.12 7-4.12v-.3c0-.83-.67-1.5-1.5-1.5', // Mail20Regular
  people:
    'M4.5 6.75a2.25 2.25 0 1 1 4.5 0 2.25 2.25 0 0 1-4.5 0M6.75 3.5a3.25 3.25 0 1 0 0 6.5 3.25 3.25 0 0 0 0-6.5m5.69 11.65q.79.33 2.06.35c1.88 0 2.92-.67 3.47-1.43a3 3 0 0 0 .53-1.5v-.07c0-.83-.67-1.5-1.5-1.5h-4.63q.36.44.53 1H17c.28 0 .5.22.5.5v.1l-.04.22q-.05.29-.3.66c-.33.46-1.04 1.02-2.66 1.02q-1.08-.01-1.69-.28-.12.43-.37.93M1.5 13c0-1.1.9-2 2-2H10a2 2 0 0 1 2 2v.08l-.01.18q-.01.17-.08.45c-.08.37-.25.86-.6 1.36-.7 1.01-2.05 1.93-4.56 1.93s-3.87-.92-4.57-1.93a4 4 0 0 1-.68-1.99V13m1 .06v.1l.06.33c.07.27.2.64.45 1C3.49 15.2 4.5 16 6.75 16s3.26-.8 3.74-1.5a3 3 0 0 0 .5-1.42l.01-.02V13a1 1 0 0 0-1-1H3.5a1 1 0 0 0-1 1zM13 7.5a1.5 1.5 0 1 1 3 0 1.5 1.5 0 0 1-3 0M14.5 5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5', // People20Regular
  table:
    'M17 5.5A2.5 2.5 0 0 0 14.5 3h-9A2.5 2.5 0 0 0 3 5.5v9A2.5 2.5 0 0 0 5.5 17h9a2.5 2.5 0 0 0 2.5-2.5zm-13 9V13h3v3H5.36A1.5 1.5 0 0 1 4 14.5m8-1.5v3H8v-3zm2.5 3H13v-3h3v1.64A1.5 1.5 0 0 1 14.5 16M12 8v4H8V8zm1 0h3v4h-3zm-1-4v3H8V4zm1 0h1.64A1.5 1.5 0 0 1 16 5.5V7h-3zM7 4v3H4V5.36A1.5 1.5 0 0 1 5.5 4zm0 4v4H4V8z', // Table20Regular
  shuffle:
    'M15.85 4.15a.5.5 0 0 0-.7.7L16.3 6c-3.33.07-5.29 1.9-7.1 3.6l-.04.03C7.28 11.4 5.53 13 2.5 13a.5.5 0 0 0 0 1c3.45 0 5.45-1.87 7.3-3.6l.04-.03C11.68 8.65 13.4 7.07 16.3 7l-1.14 1.15a.5.5 0 0 0 .7.7l2-2a.5.5 0 0 0 0-.7zM2.5 6c2.81 0 4.66 1.24 6.26 2.64l-.28.26-.46.43C6.52 8.03 4.92 7 2.5 7a.5.5 0 0 1 0-1m13.8 8c-2.7-.06-4.5-1.28-6.06-2.64l.28-.26.46-.43c1.46 1.27 3 2.27 5.31 2.33l-1.14-1.15a.5.5 0 0 1 .7-.7l2 2c.2.2.2.5 0 .7l-2 2a.5.5 0 0 1-.7-.7z', // ArrowShuffle20Regular
  merge:
    'M3 5.5c0-.28.22-.5.5-.5h1.65c1 0 1.95.43 2.62 1.17l2.2 2.5a2.5 2.5 0 0 0 1.88.83h4.44l-3.64-3.65a.5.5 0 0 1 .7-.7l4.5 4.5c.2.2.2.5 0 .7l-4.5 4.5a.5.5 0 0 1-.7-.7l3.64-3.65h-4.44c-.72 0-1.4.3-1.87.84l-2.21 2.49A3.5 3.5 0 0 1 5.15 15H3.5a.5.5 0 0 1 0-1h1.65c.72 0 1.4-.3 1.87-.84l2.21-2.49q.36-.4.81-.67a4 4 0 0 1-.8-.67l-2.22-2.5A2.5 2.5 0 0 0 5.15 6H3.5a.5.5 0 0 1-.5-.5', // Merge20Regular
  reply:
    'M7.35 3.65c.2.2.2.5 0 .7L3.71 8h6.79a7.5 7.5 0 0 1 7.5 7.5.5.5 0 0 1-1 0A6.5 6.5 0 0 0 10.5 9H3.7l3.65 3.65a.5.5 0 0 1-.7.7l-4.5-4.5a.5.5 0 0 1 0-.7l4.5-4.5c.2-.2.5-.2.7 0', // ArrowReply20Regular
  default:
    'M6.74 2.93a.5.5 0 1 1 .52-.86 7 7 0 0 1 2.88 3.03c.6 1.28.86 2.86.86 4.9v6.3l3.15-3.15a.5.5 0 0 1 .7.7l-4 4a.5.5 0 0 1-.7 0l-4-4a.5.5 0 1 1 .7-.7L10 16.29V10c0-1.96-.25-3.38-.76-4.47a6 6 0 0 0-2.5-2.6', // ArrowCurveDownRight20Regular
  check:
    'M7.03 13.9 3.56 10a.75.75 0 0 0-1.12 1l4 4.5c.29.32.79.34 1.09.03l10.5-10.5a.75.75 0 0 0-1.06-1.06z', // Checkmark20Filled
  dismiss:
    'm3.9 4.05.07-.08a.75.75 0 0 1 .98-.07l.08.07L10 8.94l4.97-4.97a.75.75 0 0 1 .98-.07l.08.07c.27.27.3.68.07.98l-.07.08L11.06 10l4.97 4.97c.27.27.3.68.07.98l-.07.08a.75.75 0 0 1-.98.07l-.08-.07L10 11.06l-4.97 4.97a.75.75 0 0 1-.98.07l-.08-.07a.75.75 0 0 1-.07-.98l.07-.08L8.94 10 3.97 5.03a.75.75 0 0 1-.07-.98l.07-.08z', // Dismiss20Filled
  edit: 'M12.92 2.87a2.97 2.97 0 0 1 4.2 4.21l-.66.67-4.2-4.2zm-1.38 1.38-8 8q-.49.5-.65 1.2l-.88 3.94a.5.5 0 0 0 .6.6l3.92-.87q.72-.16 1.24-.68l7.98-7.98z', // Edit20Filled
  question:
    'M10 2a8 8 0 1 1 0 16 8 8 0 0 1 0-16m0 1a7 7 0 1 0 0 14 7 7 0 0 0 0-14m0 10.5a.75.75 0 1 1 0 1.5.75.75 0 0 1 0-1.5m0-8a2.5 2.5 0 0 1 1.65 4.38l-.15.12-.22.17-.09.07-.16.15c-.33.36-.53.85-.53 1.61a.5.5 0 0 1-1 0 3.2 3.2 0 0 1 1.16-2.62l.25-.19.12-.1A1.5 1.5 0 0 0 10 6.5c-.83 0-1.5.67-1.5 1.5a.5.5 0 0 1-1 0A2.5 2.5 0 0 1 10 5.5', // QuestionCircle20Regular
  document:
    'M6.5 10a.5.5 0 0 0 0 1h7a.5.5 0 0 0 0-1zm0 2a.5.5 0 0 0 0 1h7a.5.5 0 0 0 0-1zm0 2a.5.5 0 0 0 0 1h7a.5.5 0 0 0 0-1zM4 4c0-1.1.9-2 2-2h4.59q.62.01 1.06.44l3.91 3.91c.28.28.44.67.44 1.06V16a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2zm2-1a1 1 0 0 0-1 1v12a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V8h-3.5A1.5 1.5 0 0 1 10 6.5V3zm5.5 4h3.3L11 3.2v3.3c0 .28.22.5.5.5', // DocumentText20Regular
  stack:
    'M2 5c0-1.1.9-2 2-2h8a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2zm2-1a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V5a1 1 0 0 0-1-1zm2 11a2 2 0 0 1-1.73-1H12a3 3 0 0 0 3-3V5.27c.6.34 1 .99 1 1.73v4a4 4 0 0 1-4 4zm2 2a2 2 0 0 1-1.73-1H12a5 5 0 0 0 5-5V7.27c.6.34 1 .99 1 1.73v2a6 6 0 0 1-6 6z', // Stack20Regular
  math: 'M9.68 3.09q-.26-.06-.7 0-.76.14-1.12.68-.39.57-.46 1.45c0 .2-.04.87-.09 1.78H9.5a.5.5 0 0 1 0 1H7.26c-.13 2.25-.3 5.15-.36 5.94v.07c-.05.57-.11 1.25-.31 1.88-.21.67-.6 1.3-1.33 1.74-1.02.63-2.13.34-2.98-.08a.5.5 0 1 1 .44-.9c.75.38 1.44.49 2.02.13v-.01c.47-.27.73-.68.9-1.18.16-.52.2-1.1.26-1.7v-.03c.06-.8.23-3.64.36-5.86H4.5a.5.5 0 1 1 0-1h1.81l.1-1.84c.05-.7.24-1.4.63-1.96.4-.57 1-.97 1.78-1.1q.59-.08 1.05.01.47.1.89.36a.5.5 0 0 1-.52.86q-.32-.19-.56-.24m7.17 6.06c.2.2.2.5 0 .7l-3.22 3.22 1.4 2.47.04.07q.09.18.15.25.07.12.25.22c.21.03.28-.01.3-.03l.13-.13.1-.14.1-.13a.5.5 0 0 1 .8.6l-.06.08c-.11.16-.28.39-.5.54q-.46.32-1.14.17l-.12-.04q-.43-.21-.67-.56-.12-.16-.2-.33l-.05-.08-.19-.32-1.07-1.9-3.05 3.04a.5.5 0 0 1-.7-.7l3.24-3.25-1.47-2.57a1 1 0 0 0-.32-.32q-.09-.03-.21.04-.18.12-.39.4a.5.5 0 1 1-.8-.6c.16-.2.38-.47.66-.65a1.2 1.2 0 0 1 1.16-.1c.3.16.53.4.7.63q.26.36.42.68l.99 1.76 3.02-3.02c.2-.2.5-.2.7 0', // MathFormula20Regular
  apps: 'M4.5 17A1.5 1.5 0 0 1 3 15.65V4.5c0-.78.6-1.42 1.36-1.5H9c.78 0 1.42.6 1.5 1.36v.4l2.19-2.27a1.5 1.5 0 0 1 2-.14l.12.1 2.76 2.72c.55.55.6 1.42.11 2.02l-.1.11-2.31 2.2h.23c.78 0 1.42.6 1.5 1.36v4.64c0 .78-.6 1.42-1.36 1.5H4.5m5-6.5H4v5c0 .22.14.4.33.47l.08.02.09.01h5zm6 0h-5V16h5a.5.5 0 0 0 .5-.4V11a.5.5 0 0 0-.41-.5zm-5-2.79V9.5h1.79zM9 4.01H4.5a.5.5 0 0 0-.5.4v5.1h5.5v-5a.5.5 0 0 0-.33-.48l-.08-.02zm5.12-.84a.5.5 0 0 0-.64-.05l-.07.06-2.62 2.71a.5.5 0 0 0-.05.63l.06.07 2.61 2.62c.17.17.43.2.62.07l.08-.06 2.76-2.63a.5.5 0 0 0 .05-.64l-.05-.06z', // Apps20Regular
  stop: 'M15.5 4c.28 0 .5.22.5.5v11a.5.5 0 0 1-.5.5h-11a.5.5 0 0 1-.5-.5v-11c0-.28.22-.5.5-.5zm-11-1C3.67 3 3 3.67 3 4.5v11c0 .83.67 1.5 1.5 1.5h11c.83 0 1.5-.67 1.5-1.5v-11c0-.83-.67-1.5-1.5-1.5z', // Stop20Regular
  alert:
    'M10 2a5.9 5.9 0 0 1 5.98 5.36l.02.22v3.82l.92 2.22.06.17.01.08.01.13a1 1 0 0 1-.75.97l-.11.02L16 15h-3.5v.17a2.5 2.5 0 0 1-5 0V15H4l-.26-.03-.13-.04a1 1 0 0 1-.6-1.05l.02-.13.05-.13L4 11.4V7.57A5.9 5.9 0 0 1 10 2m1.5 13h-3v.15a1.5 1.5 0 0 0 1.36 1.34l.14.01c.78 0 1.42-.6 1.5-1.36zM10 3a4.9 4.9 0 0 0-4.98 4.38L5 7.6v3.9l-.04.2L4 14h12l-.96-2.3-.04-.2V7.61A4.9 4.9 0 0 0 10 3', // Alert20Regular
  swap: 'M12.15 3.15c.2-.2.5-.2.7 0l3 3c.2.2.2.5 0 .7l-3 3a.5.5 0 0 1-.7-.7L14.29 7H4.5a.5.5 0 0 1 0-1h9.8l-2.15-2.15a.5.5 0 0 1 0-.7m-4.3 7c.2.2.2.5 0 .7L5.71 13h9.79a.5.5 0 0 1 0 1H5.7l2.15 2.15a.5.5 0 0 1-.7.7l-3-3a.5.5 0 0 1 0-.7l3-3c.2-.2.5-.2.7 0', // ArrowSwap20Regular
  chevronDown:
    'M15.8 7.73c.28.3.27.78-.03 1.06l-5.25 5a.75.75 0 0 1-1.04 0l-5.25-5a.75.75 0 0 1 1.04-1.08L10 12.2l4.73-4.5a.75.75 0 0 1 1.06.02', // ChevronDown20Filled
  chevronRight:
    'M7.73 4.2a.75.75 0 0 1 1.06.03l5 5.25c.28.3.28.75 0 1.04l-5 5.25a.75.75 0 1 1-1.08-1.04L12.2 10l-4.5-4.73a.75.75 0 0 1 .02-1.06', // ChevronRight20Filled
} as const;

type Glyph = keyof typeof paths;
type Accent = 'neutral' | 'trigger' | 'data' | 'connector' | 'condition' | 'loop' | 'stop';

const accents = {
  neutral: { ink: '#465974', tint: '#edf1f7', line: '#a7b5c8' },
  trigger: { ink: '#1e5f9e', tint: '#eaf4ff', line: '#81a9d4' },
  data: { ink: '#67419a', tint: '#f2edf9', line: '#b39bce' },
  connector: { ink: '#206778', tint: '#eaf6f7', line: '#87b3bf' },
  condition: { ink: '#81521a', tint: '#fcf1df', line: '#cbb08a' },
  loop: { ink: '#236248', tint: '#eaf5ef', line: '#8bb7a2' },
  stop: { ink: '#a33343', tint: '#fbeef0', line: '#cf9aa3' },
} satisfies Record<Accent, { ink: string; tint: string; line: string }>;

const branches = {
  true: ['check', 'loop'],
  false: ['dismiss', 'stop'],
  case: ['branch', 'condition'],
  default: ['default', 'neutral'],
} satisfies Record<NonNullable<GraphNode['branch']>, [Glyph, Accent]>;

const operationGlyphs = new Map<string, Glyph>([
  ['Recurrence', 'calendar'],
  ['SlidingWindow', 'calendar'],
  ['Manual', 'cursor'],
  ['Request', 'flash'],
  ['If', 'branch'],
  ['Switch', 'split'],
  ['Scope', 'scope'],
  ['Foreach', 'repeat'],
  ['Until', 'until'],
  ['Wait', 'clock'],
  ['Workflow', 'flow'],
  ['Flow', 'flow'],
  ['Compose', 'code'],
  ['Expression', 'code'],
  ['JavascriptCode', 'code'],
  ['Function', 'math'],
  ['ParseJson', 'braces'],
  ['Query', 'filter'],
  ['Table', 'table'],
  ['Join', 'merge'],
  ['Select', 'shuffle'],
  ['InitializeVariable', 'variable'],
  ['IncrementVariable', 'variable'],
  ['DecrementVariable', 'variable'],
  ['SetVariable', 'variable'],
  ['AppendToArrayVariable', 'variable'],
  ['AppendToStringVariable', 'variable'],
  ['ApiApp', 'apps'],
  ['Http', 'globe'],
  ['HttpWebhook', 'globe'],
  ['ApiManagement', 'globe'],
  ['Response', 'reply'],
  ['ApiConnection', 'plug'],
  ['OpenApiConnection', 'plug'],
  ['ApiConnectionWebhook', 'plug'],
  ['OpenApiConnectionWebhook', 'plug'],
  ['ApiConnectionNotification', 'alert'],
  ['OpenApiConnectionNotification', 'alert'],
  ['XmlValidation', 'document'],
  ['FlatFileEncoding', 'document'],
  ['FlatFileDecoding', 'document'],
  ['Xslt', 'document'],
  ['Liquid', 'document'],
  ['IntegrationAccountArtifactLookup', 'document'],
  ['Batch', 'stack'],
  ['SendToBatch', 'stack'],
  ['As2Decode', 'swap'],
  ['As2Encode', 'swap'],
  ['RosettaNetEncode', 'swap'],
  ['RosettaNetDecode', 'swap'],
  ['RosettaNetWaitForResponse', 'swap'],
  ['Changeset', 'swap'],
  ['SwiftEncode', 'swap'],
  ['Terminate', 'stop'],
]);

const connectorGlyphs = new Map<string, Glyph>([
  ['shared_office365', 'mail'],
  ['shared_outlook', 'mail'],
  ['shared_sendmail', 'mail'],
  ['shared_teams', 'people'],
  ['shared_office365users', 'people'],
  ['shared_sharepointonline', 'cloud'],
  ['shared_onedrive', 'cloud'],
  ['shared_onedriveforbusiness', 'cloud'],
  ['shared_excelonlinebusiness', 'table'],
  ['shared_commondataserviceforapps', 'table'],
  ['shared_sql', 'table'],
]);

const dataGlyphs = new Set<Glyph>([
  'code',
  'braces',
  'variable',
  'filter',
  'table',
  'merge',
  'shuffle',
  'math',
]);

function symbolFor(node: GraphNode): [Glyph, Accent] {
  if (node.branch) return branches[node.branch];
  const kind = isRecord(node.raw) ? node.raw.kind : undefined;
  const operation = operationGlyphs.get(node.type);
  const connector = connectorGlyphs.get(node.connector.toLowerCase());
  if (node.kind === 'trigger') {
    if (node.type === 'Request') {
      if (kind === 'Button') return ['cursor', 'trigger'];
      if (kind === 'Http' || kind === 'PowerPages') return ['globe', 'trigger'];
      if (kind === 'TeamsWebhook') return ['people', 'trigger'];
      if (kind === 'PowerApp' || kind === 'PowerAppV2' || kind === 'VirtualAgent')
        return ['apps', 'trigger'];
    }
    return [connector ?? operation ?? 'flash', 'trigger'];
  }
  if (node.type === 'If' || node.type === 'Switch') return [operation ?? 'branch', 'condition'];
  if (node.type === 'Foreach' || node.type === 'Until') return [operation ?? 'repeat', 'loop'];
  if (node.type === 'Terminate') return ['stop', 'stop'];
  if (node.connector || operation === 'plug' || operation === 'alert')
    return [connector ?? operation ?? 'plug', 'connector'];
  if (operation && dataGlyphs.has(operation)) return [operation, 'data'];
  return [operation ?? 'question', 'neutral'];
}

const changes = {
  added: { ink: '#176341', tint: '#e4f5eb', line: '#659e80', mark: 'M6 11h10m-5-5v10' },
  removed: { ink: '#a22e41', tint: '#fbe9ed', line: '#c2808c', mark: 'M6 11h10' },
  modified: { ink: '#7b4d16', tint: '#fff0d9', line: '#b49261', mark: '' },
};

function glyphPath(glyph: Glyph, x: number, y: number, size: number, fill: string) {
  return `<path d="${paths[glyph]}" transform="translate(${x} ${y}) scale(${size / 20})" fill="${fill}"/>`;
}

export function nodePaint(
  node: GraphNode,
  width: number,
  header: number,
  disclosure: 'expand' | 'collapse' | null,
  change: ChangeKind,
  empty = false,
) {
  const [glyph, accent] = symbolFor(node);
  const { ink, tint, line } = accents[accent];
  const iconFill = empty ? '#7c8b9e' : ink;
  const size = node.kind === 'branch' ? 20 : 26;
  const height = header || size;
  const y = (height - size) / 2;
  const artwork = [
    `<rect x="10" y="${y}" width="${size}" height="${size}" rx="5" fill="${iconFill}"/>`,
    glyphPath(glyph, 13, y + 3, size - 6, '#ffffff'),
  ];
  const badge = change === 'unchanged' || change === 'renamed' ? null : changes[change];
  if (badge) {
    const x = width - (disclosure ? 57 : 31);
    const top = (height - 22) / 2;
    const mark = badge.mark
      ? `<path d="${badge.mark}" transform="translate(${x} ${top})" fill="none" stroke="${badge.ink}" stroke-width="1.8" stroke-linecap="round"/>`
      : glyphPath('edit', x + 3, top + 3, 16, badge.ink);
    artwork.push(
      `<rect x="${x}" y="${top}" width="22" height="22" rx="11" fill="${badge.tint}" stroke="${badge.line}"/>`,
      mark,
    );
  }
  if (disclosure) {
    const top = (height - 24) / 2;
    artwork.push(
      `<rect x="${width - 32}" y="${top}" width="24" height="24" rx="5" fill="#ffffff" fill-opacity="0.75" stroke="${line}"/>`,
      glyphPath(
        disclosure === 'expand' ? 'chevronRight' : 'chevronDown',
        width - 30,
        top + 2,
        20,
        ink,
      ),
    );
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${artwork.join('')}</svg>`;
  return {
    icon: `data:image/svg+xml,${encodeURIComponent(svg)}`,
    iconHeight: height,
    iconKey: glyph,
    body: empty ? '#eef2f6' : header ? '#f8fafd' : node.kind === 'trigger' ? tint : '#ffffff',
    headerFill: empty ? '#e4e9f0' : tint,
    separator: empty ? '#cbd5e1' : line,
    marker:
      badge?.line ?? (empty ? '#b8c3d2' : header || node.kind === 'trigger' ? line : '#acbbcd'),
  };
}

const statusSymbols = new Map([
  ['succeeded', { kind: 'success', symbol: '✓', color: '#3f6857' }],
  ['failed', { kind: 'failure', symbol: '×', color: '#a33343' }],
  ['timedout', { kind: 'timeout', symbol: '◷', color: '#875119' }],
  ['skipped', { kind: 'skip', symbol: '⇥', color: '#526986' }],
]);
const unknownStatus = { kind: 'unknown', symbol: '?', color: '#596578' };

export function edgePaint(statuses: string[], change: ChangeKind) {
  const values = new Set(statuses.map((status) => status.toLowerCase()));
  const known = [...statusSymbols]
    .filter(([status]) => values.has(status))
    .map(([, paint]) => paint);
  if ([...values].some((status) => !statusSymbols.has(status))) known.push(unknownStatus);
  const defaultSuccess = known.length === 1 && known[0]?.kind === 'success';
  const symbols = defaultSuccess ? [] : known.map(({ symbol }) => symbol);
  const rawStyle =
    known.length > 1
      ? { kind: 'mixed', color: '#704884' }
      : (known[0] ?? { kind: 'direct', color: '#596f88' });
  const color =
    rawStyle.kind === 'success' || rawStyle.kind === 'direct'
      ? change === 'added'
        ? changes.added.ink
        : change === 'removed'
          ? changes.removed.ink
          : '#596f88'
      : rawStyle.color;
  const difference = change === 'added' ? '+' : change === 'removed' ? '−' : '';
  const statusLabel = [...symbols, difference].filter(Boolean).join(' ');
  return {
    statusKind: rawStyle.kind,
    marker: color,
    statusLabel,
    hasLabel: statusLabel ? 'yes' : 'no',
  };
}
