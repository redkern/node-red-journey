'use strict';

function onboarding(version = 3) {
  return {
    id: 'driver-onboarding',
    version,
    entity: 'driver',
    initial: 'welcomed',
    reenroll: 'never',
    states: {
      welcomed: {
        enter: ['welcome_push'],
        on: { trip_completed: { to: 'activated', set: { 'vars.firstTripAt': 'payload.ts' } } },
        after: [{ in: '72h', to: 'reminded' }]
      },
      reminded: {
        enter: ['reminder_sms'],
        on: { trip_completed: { to: 'activated' } },
        after: [{ in: '7d', to: 'expired' }]
      },
      activated: { enter: ['give_bonus'], final: true },
      expired: { final: true }
    }
  };
}

const HOUR = 3600000;
const DAY = 24 * HOUR;

module.exports = { onboarding, HOUR, DAY };
