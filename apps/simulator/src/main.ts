import { integer, log, serviceHealth, shutdown } from '../../../packages/config/src/runtime.js';

if (process.env.NODE_ENV === 'production' || process.env.SIMULATION_ENABLED === 'false') {
  const {close}=serviceHealth(integer('HEALTH_PORT',9103,1,65535),async()=>true);
  log('simulator.disabled');
  shutdown(close);
} else {
  await import('./run.js');
}
