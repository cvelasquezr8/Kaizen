const ROOMS = {
  Fern: { beds: 2, floor: 0 },
  Juniper: { beds: 3, floor: 1 },
  Larch: { beds: 4, floor: 1 },
};

export function requireRoom(name, guests) {
  const room = ROOMS[name];
  if (!room) throw new Error(`no room called ${name}`);
  if (guests > room.beds) throw new Error(`${name} has ${room.beds} beds`);
  return room;
}

export const floorOf = (name) => ROOMS[name].floor;
