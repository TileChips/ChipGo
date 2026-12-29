// Local to the two DSH scanners. Keep both their named and default fs imports.
import fs from 'node:fs';
import {readFileSync} from './host-preload.cjs';
export * from 'node:fs';
export {readFileSync};
export default Object.create(fs, {readFileSync: {value: readFileSync}});
