This addon was made for private smps with friends that you may or may not trust. No added items, blocks, or mobs. Every feature has been added in the most vanilla way I could think of. Like warpstones are just lodestones and lodestone compasses. You don't spawn with guidebooks, starter kits, or anything like that

Nothing requires admin intervention. Every player has just as much power as the next. There are admin options and such because, as I found out from playing with this addon for almost a year, you have to have them

## Features

### Claims
- **Golden shovel**: Hold a golden shovel and sneak-interact ( or send `/claim corner` in chat) to set two corners. Use it without sneaking (or use `/claim` or `/c`) to open the claims menu. You can even break a claim corner with a golden shovel to resize it (shrinking gives you back your claim blocks)
- **Protections**: Due to limitations of the bedrock scripting api, there's only so much that can be protected. Whenever more beforeEvents and such are added, I update the pack to add more protections. I used to try to do work arounds to protect more things before there was an official way to do it but that caused more problems than it fixed
  - Your claim is protected from: explosions , water/lava/powder snow buckets, piston pushing and pulling blocks even from outside, disallowed items (like sculk catalysts), and damage against pets, passive mobs, neutral mobs, and "utility entities" like armor stands, item frames, boats, and minecarts
 - Players can be limited from: placing blocks, breaking blocks, using doors/gates, toggling redstone switches, opening containers, using workstations, using beds, editing signs, using fishing rods, throwing throwables (potions, tridents, eggs, etc.), using bows and crossbows, and using spears
- **Claim blocks**: By default, you start with 2,304 claim blocks, can have up to 3 claims (minimum 8x8 width), and gain 128 claim blocks every hour of active playtime (unless you are an outlaw)
- **Permissions**:  You can set the global permissions for everyone or even per-player permissions

### Outlaw system
This was made so that there are consequences for killing other players. I can't really detect if a player got trapped and things like that but direct pvp is at least punished

Killing someone raises your outlaw level by 1 (60 minutes per kill) and makes your name tag red, but killing an outlaw doesn't

- **Levels**
  - **Stage 1+**: Villagers and wandering traders won't trade with you
  - **Stage 2+**: You stop earning claim blocks and can't tame animals
  - **Stage 3+**: Can't ride mounts
  - **Stage 5+**: Iron golems try to kill you and pillagers start spawning around you

### Keep inventory
I remember seeing an addon that made allays pick up your stuff when you die. I took that idea and made a few improvements like how it puts your stuff back in the same inventory slots

Items with curse of vanishing disappear, you keep half your xp, and damage gets applied to your gear. The gear damage scales with durability and won't break your stuff

### Lodestone
When you make a lodestone compass, you can then teleport back to it as long as the lodestone is still there. You can't have someone move the lodestone and still teleport to it; it has to be in the same spot where it was bound

### Vein mining
Crouch and break blocks to mine up to 256 blocks within a 24-block radius

- Pickaxes: Ores, ancient debris, and glowstone
- Axes: Logs, stems, bark, melons, pumpkins, creaking hearts, and mangrove roots
- Shovels: Sand, gravel, and clay
- Hoes and shears: Leaves, wart blocks, sponges, hay, shroomlight, target blocks, and dried kelp blocks
- Shears: Wool
- Swords: Cobwebs
- Anything with silk touch: Glass, ice, bookshelves, coral, leaves

It won't break blocks in a claim if you don't have permission to break blocks in that claim. It will also not break your tools. It will stop and play a sound when your tool is about to break. It won't work if you are too hungry as well

### Saturation
Removes the delay between when you eat and start healing

### Anti-dupe and anti-xray
It detects the hopper bundle dupe, the furnace xp and block dupe, and clears items that are on your cursor when you join

### Offline trident killer
Tridents drop xp when killing even when the owner is offline

### Misc
- Skeletons strafe and wither skeletons shoot flaming arrows
- Injured endermen teleport behind you
- **Mount improvements**
 - Horses, mules, and zombie horses are immune to fall damage
 - Horses jump high but aren't that fast
 - Donkeys are fast but don't jump high
 - Mules jump high and run fast
 - Skeleton horses all have the same stats. You can breathe underwater while riding one
 - Striders give you `fire_resistance`
 - Pigs are faster and boost longer
 - Happy ghasts fly faster when you hit them with a speed potion or if there's a speed beacon nearby

### Quality of life
- **Stack sizes**
 - Honey bottles stack to 64
 - Potions, stews, boats, chest boats, bamboo rafts, beds, saddles, horse armor, harnesses, banner patterns, enchanted books, goat horns, and minecarts stack to 16
 - Splash potions and spyglasses stack to 8
 - Lingering potions stack to 4
- **Crafting recipes**
  - Smelt or campfire-cook rotten flesh into leather
  - Craft horse armor, gravel from flint, blackstone from basalt and cobblestone, coral blocks from coral/fans, and dispensers from droppers
  - Craft cobblestone recipes with cobbled deepslate (pistons, observers, dispensers, droppers, levers)
  - Slabs to full blocks, more trap doors and stairs, some other stuff from bedrocktweaks.net
  - Unpack wool, nether wart blocks, magma blocks, and packed/blue ice
  - Universal dyeing for terracotta, glass, glass panes, and concrete powder
  - Sandstone dyeing
  - Smelting concrete powder into stained glass

### Admin
Regular gameplay requires zero admin input, but ops still have controls via `/admin` or `/a`

- Dimension lock
 - Lock or unlock the nether and end
- World border
 - Per-dimension world border
- Feature toggles
