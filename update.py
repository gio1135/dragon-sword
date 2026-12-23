import os
import sys
import json
import shutil
import re
import uuid
import glob
import urllib.request
import subprocess

PROJECT_DIR = r"C:\Users\gio1135\Projects\Dragon sword"
BP_DIR = os.path.join(PROJECT_DIR, "BP")
RP_DIR = os.path.join(PROJECT_DIR, "RP")

MOJANG_DIR = r"C:\Users\gio1135\AppData\Roaming\Minecraft Bedrock\Users\Shared\games\com.mojang"
DEV_BP_ROOT = os.path.join(MOJANG_DIR, "development_behavior_packs")
DEV_RP_ROOT = os.path.join(MOJANG_DIR, "development_resource_packs")
ARCHIVE_EXTENSIONS = {".zip", ".mcpack", ".mcaddon"}
# Packs listed here are skipped during deployment. betatoast2 is now deployed normally.
REFERENCE_ONLY_PACK_DIRS = set()
V3_SETTINGS_MANIFESTS = {
  os.path.normcase(os.path.abspath(os.path.join(
    os.path.join(PROJECT_DIR, '32k packs'),
    'Bedrock Dynamic Lights 32k',
    'BedrockDynamicLights_RP',
    'manifest.json',
  ))),
}
PACK_UUID_OVERRIDES = {
  '99a79ca4-eb17-44cf-96fb-f5c997937180': '893441b1-994e-4bd4-bd36-f7236d171060',
  '265effa5-547e-4156-bd7c-521b82119702': 'f043ccf9-a9b9-47f2-afc3-45d04300d46d',
  '29e9984c-9998-40a9-b8fe-d294b977f0c0': '65dec6c4-65da-4492-953a-52c5ee5d4f9c',
  'd481f05a-f125-4e3c-9d8f-794b7e94c350': 'bebe7ca4-13be-45eb-ba81-13c7043c01d3',
  '23d7c8ce-3155-4969-bdd6-453c3a4b92b6': '9aa9698a-b4db-40f6-96ca-f96653ff70dc',
  'f3b4ded7-03e5-40ee-996e-ef26377436f4': '2c4a7811-4e61-47fc-866a-12fd36e974a8',
  'f6f4930f-78dd-49aa-aeb7-7634b521635a': '69cd5c38-f5c1-4920-ad63-1a25594dadff',
  'c4c870e1-86a4-444a-a508-002feedd5bbb': 'a7f4b63e-eb26-4cdc-a5f6-5ccbd12a0029',
  '85a4c009-475f-4aa4-8142-df349ab7aa03': 'dd5e5a58-ee63-4335-8890-a63fbb93d61c',
}

def strip_newlines(path):
  if not os.path.exists(path):
    return
  with open(path, 'rb') as f:
    data = f.read()
  cleaned = data.rstrip(b'\r\n')
  with open(path, 'wb') as f:
    f.write(cleaned)

def write_clean_file(path, content):
  os.makedirs(os.path.dirname(path), exist_ok=True)
  lines = content.split('\n')
  stripped_lines = [line.rstrip() for line in lines]
  result = '\n'.join(stripped_lines).rstrip('\r\n')
  with open(path, 'w', encoding='utf-8', newline='\n') as f:
    f.write(result)
  strip_newlines(path)

def write_clean_json(path, data):
  content = json.dumps(data, indent=2)
  write_clean_file(path, content)

def manifest_version_vector(value, field, path):
  if isinstance(value, list):
    if len(value) == 3 and all(type(part) is int and part >= 0 for part in value):
      return value
  elif isinstance(value, str):
    match = re.fullmatch(r'(\d+)\.(\d+)\.(\d+)', value)
    if match:
      return [int(part) for part in match.groups()]
  raise ValueError(f'Invalid format v2 version {field} in {path}: {value!r}')

def normalize_manifest_to_v2(data, path):
  if os.path.normcase(os.path.abspath(path)) in V3_SETTINGS_MANIFESTS:
    return False
  header = data.get('header')
  if not isinstance(header, dict) or not isinstance(data.get('modules'), list):
    return False
  original = json.dumps(data, sort_keys=True)

  for field in ('name', 'uuid', 'version', 'min_engine_version'):
    if field not in header:
      raise ValueError(f'Missing header.{field} in {path}')
  header['uuid'] = PACK_UUID_OVERRIDES.get(header['uuid'], header['uuid'])

  for field in ('version', 'min_engine_version', 'base_game_version'):
    if field in header:
      header[field] = manifest_version_vector(header[field], f'header.{field}', path)
  for module in data['modules']:
    for field in ('type', 'uuid', 'version'):
      if field not in module:
        raise ValueError(f'Missing module.{field} in {path}')
    module['uuid'] = PACK_UUID_OVERRIDES.get(module['uuid'], module['uuid'])
    module['version'] = manifest_version_vector(module['version'], 'module.version', path)
  for dependency in data.get('dependencies', []):
    if 'version' not in dependency:
      raise ValueError(f'Missing dependency.version in {path}')
    if 'uuid' in dependency:
      dependency['uuid'] = PACK_UUID_OVERRIDES.get(dependency['uuid'], dependency['uuid'])
      dependency['version'] = manifest_version_vector(dependency['version'], 'dependency.version', path)

  for subpack in data.get('subpacks', []):
    if not isinstance(subpack, dict):
      continue
    tier = subpack.pop('memory_performance_tier', subpack.get('memory_tier', 0))
    subpack.pop('memory_tier', None)
    if not isinstance(tier, int) or isinstance(tier, bool) or not 0 <= tier <= 5:
      tier = 0
    subpack['memory_tier'] = tier

  if 'settings' in data:
    data.pop('settings')
    print(f'Warning: removed v3-only pack settings from {path}; stable format v2 does not support them')
  data['format_version'] = 2
  return json.dumps(data, sort_keys=True) != original

PACKAGING_METADATA_FIELDS = {'authors', 'generated_with', 'license', 'product_type', 'url'}

def sanitize_manifest_fields(data):
  changed = False
  metadata = data.get('metadata')
  if isinstance(metadata, dict):
    for key in list(metadata):
      if key not in PACKAGING_METADATA_FIELDS:
        del metadata[key]
        changed = True
  subpacks = data.get('subpacks')
  if isinstance(subpacks, list):
    for subpack in subpacks:
      if not isinstance(subpack, dict):
        continue
      had_v3_tier = 'memory_performance_tier' in subpack
      tier = subpack.pop('memory_performance_tier', subpack.get('memory_tier', 0))
      if had_v3_tier:
        changed = True
      if not isinstance(tier, int) or isinstance(tier, bool) or not 0 <= tier <= 5:
        tier = 0
      if subpack.get('memory_tier') != tier:
        subpack['memory_tier'] = tier
        changed = True
  if 'settings' in data:
    data.pop('settings')
    changed = True
  return changed

def normalize_manifests_to_v2():
  changed = 0
  for base in (os.path.join(PROJECT_DIR, 'BP'), os.path.join(PROJECT_DIR, 'RP'), os.path.join(PROJECT_DIR, '32k packs')):
    for root, _, filenames in os.walk(base):
      if 'manifest.json' not in filenames:
        continue
      path = os.path.join(root, 'manifest.json')
      if os.path.normcase(os.path.abspath(path)) in V3_SETTINGS_MANIFESTS:
        continue
      with open(path, 'r', encoding='utf-8-sig') as f:
        data = json.load(f)
      if not isinstance(data, dict) or not isinstance(data.get('header'), dict):
        continue
      if not isinstance(data.get('modules'), list):
        continue
      changed_manifest = normalize_manifest_to_v2(data, path)
      if sanitize_manifest_fields(data):
        changed_manifest = True
      if changed_manifest:
        write_clean_json(path, data)
        changed += 1
  return changed

PRIVATE_GIT_DIR = os.path.join(PROJECT_DIR, ".git-private")
PRIVATE_PATHS = [
  "32k packs",
  "Documentation",
  "Tools",
  ".agents",
  ".qwen",
  "BedrockRelay_plugins",
  "Illusioner_Port",
  "Queued skins",
  "Queued structures/processed",
  ".agentrules.md",
  ".cursorrules",
  ".gitignore",
  "GIT_WORKFLOW.md",
  "clean.py",
  "download_docs.bat",
  "Dragon sword.code-workspace",
  "Minecraft Economy Loot Mapping.pdf",
  "update.py",
  "update_trades.py",
]
PRIVATE_EXCLUDES = [
  ":(exclude,glob)**/node_modules/**",
  ":(exclude,glob)**/__pycache__/**",
  ":(exclude,glob)**/*.zip",
  ":(exclude,glob)**/*.mcpack",
  ":(exclude,glob)**/*.mcaddon",
  ":(exclude,glob)**/ContentLog*.txt",
]

def private_git(*args):
  return subprocess.run(
    ["git", f"--git-dir={PRIVATE_GIT_DIR}", f"--work-tree={PROJECT_DIR}", *args],
    capture_output=True, text=True, encoding="utf-8", errors="replace"
  )

def save_private_snapshot(message):
  if not os.path.isdir(PRIVATE_GIT_DIR):
    return
  paths = [
    path for path in PRIVATE_PATHS
    if os.path.exists(os.path.join(PROJECT_DIR, path)) or private_git("ls-files", "--", path).stdout.strip()
  ]
  added = private_git("add", "-f", "-A", "--", *paths, *PRIVATE_EXCLUDES)
  if added.returncode != 0:
    print(f"Private save point skipped: {added.stderr.strip()}")
    return
  if private_git("diff", "--cached", "--quiet").returncode == 0:
    print("Private save point: no changes since the last one")
    return
  committed = private_git("commit", "-q", "-m", message)
  if committed.returncode != 0:
    print(f"Private save point failed: {committed.stderr.strip()}")
    return
  print(f"Private save point: {message}")

def read_manifest(path):
  if not os.path.exists(path):
    return None
  try:
    with open(path, 'r', encoding='utf-8') as f:
      content = strip_json_comments(f.read())
      return json.loads(content, strict=False)
  except Exception:
    return None

def format_json_compact(obj, indent=0):
  sp = '  ' * indent
  sp1 = '  ' * (indent + 1)
  if isinstance(obj, dict):
    if not obj:
      return '{}'
    items = []
    for k, v in obj.items():
      items.append(f'{sp1}{json.dumps(k)}: {format_json_compact(v, indent + 1)}')
    return '{\n' + ',\n'.join(items) + '\n' + sp + '}'
  elif isinstance(obj, list):
    if len(obj) <= 3 and all(isinstance(x, (int, float)) for x in obj):
      inner = ', '.join(json.dumps(x) for x in obj)
      return f'[ {inner} ]'
    if not obj:
      return '[]'
    items = []
    for v in obj:
      items.append(f'{sp1}{format_json_compact(v, indent + 1)}')
    return '[\n' + ',\n'.join(items) + '\n' + sp + ']'
  else:
    return json.dumps(obj)

def write_manifest(path, data):
  with open(path, 'w', encoding='utf-8') as f:
    f.write(format_json_compact(data))

def bump_version(version_array, bump_type):
  if bump_type == 'major':
    version_array[0] += 1
    version_array[1] = 0
    version_array[2] = 0
  elif bump_type == 'minor':
    version_array[1] += 1
    version_array[2] = 0
  elif bump_type == 'patch':
    version_array[2] += 1
  return version_array

def version_to_string(value):
  if isinstance(value, str):
    return value
  if isinstance(value, (list, tuple)):
    return '.'.join(str(x) for x in value)
  return str(value)

def version_like(template, version_string):
  # Keep the manifest's existing version style: format 2 uses arrays,
  # format 3 uses semver strings.
  if isinstance(template, str):
    return version_string
  parts = [int(x) for x in re.findall(r'\d+', version_string)[:3]]
  while len(parts) < 3:
    parts.append(0)
  return parts

def clean_pack_archives(*directories):
  for directory in dict.fromkeys(os.path.abspath(path) for path in directories):
    if not os.path.isdir(directory):
      continue
    for filename in os.listdir(directory):
      path = os.path.join(directory, filename)
      if os.path.isfile(path) and os.path.splitext(filename)[1].lower() in ARCHIVE_EXTENSIONS:
        os.remove(path)
        print(f"Removed pack archive: {path}")

def clean_all_pack_archives():
  clean_pack_archives(
    PROJECT_DIR,
    os.path.join(PROJECT_DIR, 'External packs', 'betatoast2 tweaks'),
    DEV_BP_ROOT,
    DEV_RP_ROOT,
    os.path.join(MOJANG_DIR, 'behavior_packs'),
    os.path.join(MOJANG_DIR, 'resource_packs'),
  )

def strip_json_comments(text):
  pattern = r'(".*?"|\'.*?\')|(/\*.*?\*/|//[^\r\n]*$)'
  regex = re.compile(pattern, re.MULTILINE | re.DOTALL)
  def _replacer(match):
    if match.group(2) is not None:
      return ""
    else:
      return match.group(1)
  return regex.sub(_replacer, text)

def build_mounts():
  print("Building mounts from local bedrock-samples...")
  mounts = ['horse.json', 'camel.json', 'camel_husk.json', 'donkey.json', 'mule.json', 'zombie_horse.json']
  samples_dir = os.path.join(PROJECT_DIR, "Docs", "bedrock-samples-v1.26.70.3-full", "behavior_pack", "entities")

  for mount in mounts:
    source_path = os.path.join(samples_dir, 'horse.json' if mount == 'zombie_horse.json' else mount)
    try:
      if not os.path.exists(source_path):
        print(f"  Skipped {mount}: not found in local samples")
        continue
      with open(source_path, 'r', encoding='utf-8') as f:
        content = f.read()

      content = strip_json_comments(content)
      data = json.loads(content)

      entity = data.get("minecraft:entity", {})
      components = entity.get("components", {})
      component_groups = entity.get("component_groups", {})

      if mount == 'zombie_horse.json':
        entity.get('description', {})['identifier'] = 'minecraft:zombie_horse'

      def update_float(obj):
        for k, v in obj.items():
          if k == "minecraft:behavior.float" and isinstance(v, dict):
            v["time_under_water_to_dismount_passengers"] = 999999.0

      update_float(components)
      for cg_name, cg in component_groups.items():
        update_float(cg)

      if mount in ['horse.json', 'zombie_horse.json']:
        components['minecraft:movement'] = {'value': {'range_min': 0.12, 'range_max': 0.25}}
        components['minecraft:horse.jump_strength'] = {'value': {'range_min': 0.6, 'range_max': 0.95}}
        if mount == 'zombie_horse.json':
          components['minecraft:health'] = {'value': 25, 'max': 25}
        components['minecraft:damage_sensor'] = {'triggers': [{'cause': 'fall', 'deals_damage': 'no'}]}
      elif mount == 'mule.json':
        components['minecraft:movement'] = {'value': {'range_min': 0.16, 'range_max': 0.4}}
        components['minecraft:horse.jump_strength'] = {'value': {'range_min': 0.6, 'range_max': 0.95}}
        components['minecraft:damage_sensor'] = {'triggers': [{'cause': 'fall', 'deals_damage': 'no'}]}
      elif mount == 'donkey.json':
        components['minecraft:movement'] = {'value': {'range_min': 0.16, 'range_max': 0.4}}
        components['minecraft:horse.jump_strength'] = {'value': {'range_min': 0.3, 'range_max': 0.5}}
      elif mount in ['camel.json', 'camel_husk.json']:
        for cg_name, cg in component_groups.items():
          if 'minecraft:dash_action' in cg:
            cg['minecraft:dash_action']['horizontal_momentum'] = 12.0
        if 'minecraft:dash_action' in components:
          components['minecraft:dash_action']['horizontal_momentum'] = 12.0

      out_path = os.path.join(BP_DIR, "entities", mount)
      os.makedirs(os.path.dirname(out_path), exist_ok=True)
      with open(out_path, 'w', encoding='utf-8') as f:
        json.dump(data, f, indent=2)
      print(f"  Successfully patched {mount}")

    except Exception as e:
      print(f"  Failed to process {mount}: {e}")

def normalized_pack_name(name):
  name = re.sub(r'\s+\(dev\)$', '', str(name), flags=re.IGNORECASE)
  name = re.sub(r'\s+v?\d+\.\d+\.\d+$', '', name, flags=re.IGNORECASE)
  return name.strip().casefold()

def ignore_pack_archives(directory, names):
  return {
    name for name in names
    if os.path.splitext(name)[1].lower() in ARCHIVE_EXTENSIONS
  }

def dev_uuid(value):
  return str(uuid.uuid5(uuid.NAMESPACE_URL, f"dragon-sword-dev:{str(value).lower()}"))

def devify_uuid(value):
  value = str(value)
  if not value:
    return value
  new_char = 'f' if value[0].lower() != 'f' else 'e'
  return new_char + value[1:]

def update_dev_manifest(manifest_path, stable_name, managed_uuid_map):
  manifest = read_manifest(manifest_path)
  if not manifest or 'header' not in manifest:
    raise ValueError(f"Unable to read pack manifest: {manifest_path}")
  manifest['header']['name'] = f"{stable_name} (dev)"
  if manifest['header'].get('uuid'):
    manifest['header']['uuid'] = dev_uuid(manifest['header']['uuid'])
  for module in manifest.get('modules', []):
    if module.get('uuid'):
      module['uuid'] = dev_uuid(module['uuid'])
  for dependency in manifest.get('dependencies', []):
    dependency_uuid = str(dependency.get('uuid', '')).lower()
    if dependency_uuid in managed_uuid_map:
      dependency['uuid'] = managed_uuid_map[dependency_uuid]
  write_manifest(manifest_path, manifest)

def deploy_external_packs(bump_type='patch'):
  source_roots = [os.path.join(PROJECT_DIR, '32k packs')]
  source_packs = []
  seen_uuids = set()

  for root_dir in source_roots:
    if not os.path.isdir(root_dir):
      continue
    for pack_name in sorted(os.listdir(root_dir)):
      if pack_name.casefold() in REFERENCE_ONLY_PACK_DIRS:
        continue
      pack_path = os.path.join(root_dir, pack_name)
      if not os.path.isdir(pack_path):
        continue
      for sub in sorted(os.listdir(pack_path)):
        sub_path = os.path.join(pack_path, sub)
        manifest_path = os.path.join(sub_path, 'manifest.json')
        manifest = read_manifest(manifest_path) if os.path.isdir(sub_path) else None
        if not manifest or not manifest.get('header', {}).get('uuid'):
          continue
        pack_uuid = str(manifest['header']['uuid']).lower()
        if pack_uuid in seen_uuids:
          continue
        seen_uuids.add(pack_uuid)
        module_types = {module.get('type') for module in manifest.get('modules', [])}
        pack_type = 'behavior' if module_types & {'data', 'script'} else 'resource'
        source_packs.append({
          'name': manifest['header'].get('name', sub),
          'uuid': pack_uuid,
          'type': pack_type,
          'path': sub_path,
        })

  roots_by_type = {
    'behavior': (DEV_BP_ROOT, os.path.join(MOJANG_DIR, 'behavior_packs')),
    'resource': (DEV_RP_ROOT, os.path.join(MOJANG_DIR, 'resource_packs')),
  }
  managed_names = {'behavior': set(), 'resource': set()}
  managed_uuids = {'behavior': set(), 'resource': set()}
  for pack in source_packs:
    managed_names[pack['type']].add(normalized_pack_name(pack['name']))
    managed_uuids[pack['type']].add(pack['uuid'])
    managed_uuids[pack['type']].add(dev_uuid(pack['uuid']).lower())
  managed_uuid_map = {
    pack['uuid']: dev_uuid(pack['uuid'])
    for pack in source_packs
  }

  dev_only = bump_type == 'dev'
  dev_uuids = {dev_uuid(pack['uuid']).lower() for pack in source_packs}
  for pack_type, roots in roots_by_type.items():
    for root in roots:
      if not os.path.isdir(root):
        continue
      for entry in os.scandir(root):
        if not entry.is_dir():
          continue
        manifest_path = os.path.join(entry.path, 'manifest.json')
        manifest = read_manifest(manifest_path)
        header = manifest.get('header', {}) if manifest else {}
        existing_uuid = str(header.get('uuid', '')).lower()
        existing_name = normalized_pack_name(header.get('name', entry.name))
        is_dev_copy = existing_uuid in dev_uuids or bool(re.search(r'\(dev\)\s*$', str(header.get('name', entry.name)), re.IGNORECASE)) or bool(re.search(r'\(dev\)\s*$', entry.name, re.IGNORECASE))
        if dev_only and not is_dev_copy:
          continue
        if (
          existing_uuid in managed_uuids[pack_type]
          or existing_name in managed_names[pack_type]
          or normalized_pack_name(entry.name) in managed_names[pack_type]
        ):
          shutil.rmtree(entry.path)

  for pack in source_packs:
    stable_name = re.sub(r'\s+\(dev\)$', '', str(pack['name']), flags=re.IGNORECASE).strip()
    dev_name = f"{stable_name} (dev)"
    dev_root = roots_by_type[pack['type']][0]
    os.makedirs(dev_root, exist_ok=True)
    targets = ((dev_name, True),) if dev_only else ((stable_name, False), (dev_name, True))
    for target_name, is_dev in targets:
      target_path = os.path.join(dev_root, target_name)
      if os.path.exists(target_path):
        if os.path.isdir(target_path):
          shutil.rmtree(target_path)
        else:
          os.remove(target_path)
      shutil.copytree(pack['path'], target_path, ignore=ignore_pack_archives)
      if is_dev:
        update_dev_manifest(
          os.path.join(target_path, 'manifest.json'),
          stable_name,
          managed_uuid_map
        )
      print(f"Deployed {target_name} to {target_path}")

def deploy_pack_copy(source_dir, target_dir):
  if not os.path.isdir(source_dir):
    return False
  if os.path.exists(target_dir):
    if os.path.isdir(target_dir):
      shutil.rmtree(target_dir)
    else:
      os.remove(target_dir)
  os.makedirs(os.path.dirname(target_dir), exist_ok=True)
  shutil.copytree(source_dir, target_dir, ignore=ignore_pack_archives)
  return True

def devify_main_manifest(manifest_path):
  data = read_manifest(manifest_path)
  if not data:
    return
  header = data.setdefault('header', {})
  header['name'] = f"{header.get('name', 'Dragon sword')} (dev)"
  if header.get('uuid'):
    header['uuid'] = devify_uuid(header['uuid'])
  for module in data.get('modules', []):
    if module.get('uuid'):
      module['uuid'] = devify_uuid(module['uuid'])
  for dependency in data.get('dependencies', []):
    if dependency.get('uuid'):
      dependency['uuid'] = devify_uuid(dependency['uuid'])
  write_manifest(manifest_path, data)

def deploy_main_packs(bump_type):
  regular_roots = {
    'behavior': os.path.join(MOJANG_DIR, 'behavior_packs'),
    'resource': os.path.join(MOJANG_DIR, 'resource_packs'),
  }

  for source_dir, dev_root, pack_type in (
    (BP_DIR, DEV_BP_ROOT, 'behavior'),
    (RP_DIR, DEV_RP_ROOT, 'resource'),
  ):
    regular_dir = os.path.join(regular_roots[pack_type], 'Dragon sword')
    if bump_type != 'dev' and os.path.exists(regular_dir):
      if os.path.isdir(regular_dir):
        shutil.rmtree(regular_dir)
      else:
        os.remove(regular_dir)
      print(f"Removed stable Dragon sword copy from {regular_dir}")

    stable_dir = os.path.join(dev_root, 'Dragon sword')
    if bump_type != 'dev' and deploy_pack_copy(source_dir, stable_dir):
      print(f"Deployed Dragon sword to {stable_dir}")

    dev_dir = os.path.join(dev_root, 'Dragon sword (dev)')
    if deploy_pack_copy(source_dir, dev_dir):
      devify_main_manifest(os.path.join(dev_dir, 'manifest.json'))
      print(f"Deployed Dragon sword (dev) to {dev_dir}")

def parse_ver_tuple(ver):
  if isinstance(ver, list):
    return [int(x) for x in ver[:3]]
  if isinstance(ver, str):
    parts = [int(x) for x in re.findall(r'\d+', ver)[:3]]
    while len(parts) < 3:
      parts.append(0)
    return parts
  return [1, 0, 0]

def format_ver_value(template, v_list):
  if isinstance(template, str):
    return '.'.join(str(x) for x in v_list)
  return list(v_list)

def write_clean_pack_json(path, data):
  text = json.dumps(data, indent=2)
  cleaned = '\n'.join(line.rstrip() for line in text.splitlines()).rstrip('\r\n')
  with open(path, 'w', encoding='utf-8', newline='\n') as f:
    f.write(cleaned)

def collect_32k_packs():
  packs_dir = os.path.join(PROJECT_DIR, '32k packs')
  if not os.path.isdir(packs_dir):
    return []
  result = []
  for pack_name in sorted(os.listdir(packs_dir)):
    if pack_name.casefold() in REFERENCE_ONLY_PACK_DIRS:
      continue
    pack_dir = os.path.join(packs_dir, pack_name)
    if not os.path.isdir(pack_dir):
      continue
    bp_dir = None
    rp_dir = None
    for sub in sorted(os.listdir(pack_dir)):
      sub_path = os.path.join(pack_dir, sub)
      man_path = os.path.join(sub_path, 'manifest.json')
      if not os.path.isdir(sub_path) or not os.path.exists(man_path):
        continue
      m = read_manifest(man_path)
      if not m:
        continue
      mod_types = {mod.get('type') for mod in m.get('modules', [])}
      if mod_types & {'data', 'script'}:
        bp_dir = sub_path
      elif 'resources' in mod_types:
        rp_dir = sub_path
    if bp_dir or rp_dir:
      result.append((pack_dir, pack_name, bp_dir, rp_dir))
  return result

def snapshot_32k_versions():
  snap = {}
  for pack_dir, _, bp_dir, rp_dir in collect_32k_packs():
    best = [0, 0, 0]
    for sub_dir in (bp_dir, rp_dir):
      if not sub_dir:
        continue
      m = read_manifest(os.path.join(sub_dir, 'manifest.json'))
      if m and 'header' in m and 'version' in m['header']:
        cand = parse_ver_tuple(m['header']['version'])
        if cand > best:
          best = cand
    snap[pack_dir] = best
  return snap

def versionless_pack_name(name):
  name = re.sub(r'\s+\(dev\)$', '', str(name), flags=re.IGNORECASE)
  return re.sub(r'\s+v?\d+\.\d+\.\d+$', '', name, flags=re.IGNORECASE).strip()

def sync_32k_pack_versions(before_versions, bump_type):
  for pack_dir, pack_name, bp_dir, rp_dir in collect_32k_packs():
    man_paths = []
    manifests = {}
    pack_uuids = set()
    cur_best = [0, 0, 0]
    for sub_dir in (bp_dir, rp_dir):
      if not sub_dir:
        continue
      mp = os.path.join(sub_dir, 'manifest.json')
      m = read_manifest(mp)
      if not m or 'header' not in m:
        continue
      man_paths.append((sub_dir, mp))
      manifests[sub_dir] = m
      if 'uuid' in m['header']:
        pack_uuids.add(m['header']['uuid'])
      cand = parse_ver_tuple(m['header'].get('version', [1, 0, 0]))
      if cand > cur_best:
        cur_best = cand
    if not manifests:
      continue
    prev_v = before_versions.get(pack_dir, [0, 0, 0])
    base_v = cur_best if cur_best >= prev_v else prev_v
    new_v = bump_version(list(base_v), bump_type) if bump_type in ('major', 'minor', 'patch') else list(base_v)
    v_str = '.'.join(str(x) for x in new_v)
    old_str = '.'.join(str(x) for x in base_v)
    for sub_dir, mp in man_paths:
      m = manifests[sub_dir]
      old_raw_ver = m['header'].get('version')
      new_val = format_ver_value(old_raw_ver, new_v)
      m['header']['version'] = new_val
      h_name = m['header'].get('name', pack_name)
      m['header']['name'] = versionless_pack_name(h_name)
      h_desc = m['header'].get('description')
      if isinstance(h_desc, str):
        h_desc = re.sub(r'\s+v?\d+\.\d+\.\d+\s*$', '', h_desc, flags=re.IGNORECASE).strip()
        m['header']['description'] = f'{h_desc} v{v_str}'.strip()
      else:
        m['header']['description'] = f'v{v_str}'
      for mod in m.get('modules', []):
        if mod.get('version') == old_raw_ver:
          mod['version'] = format_ver_value(mod['version'], new_v)
      for dep in m.get('dependencies', []):
        if dep.get('uuid') in pack_uuids:
          dep['version'] = format_ver_value(dep.get('version', old_raw_ver), new_v)
      write_clean_pack_json(mp, m)
      texts_dir = os.path.join(sub_dir, 'texts')
      if os.path.isdir(texts_dir):
        for fname in os.listdir(texts_dir):
          if not fname.endswith('.lang'):
            continue
          lp = os.path.join(texts_dir, fname)
          with open(lp, 'r', encoding='utf-8', errors='ignore') as f:
            lang_raw = f.read()
          lang_lines = []
          for line in lang_raw.splitlines():
            if line.startswith('pack.name='):
              key, value = line.split('=', 1)
              line = f'{key}={versionless_pack_name(value)}'
            elif line.startswith('pack.description='):
              key, value = line.split('=', 1)
              value = re.sub(r'\s+v?\d+\.\d+\.\d+\s*$', '', value, flags=re.IGNORECASE).strip()
              line = f'{key}={value} v{v_str}'.strip()
            lang_lines.append(line)
          lang_new = '\n'.join(lang_lines)
          if lang_new != lang_raw:
            cleaned = '\n'.join(line.rstrip() for line in lang_new.splitlines()).rstrip('\r\n')
            with open(lp, 'w', encoding='utf-8', newline='\n') as f:
              f.write(cleaned)
    if new_v != base_v:
      print(f'  {pack_name}: {old_str} -> {v_str}')
    else:
      print(f'  {pack_name}: {v_str}')

def merge_manifest_override(manifest, override):
  for key, value in override.items():
    if isinstance(value, dict) and isinstance(manifest.get(key), dict):
      merge_manifest_override(manifest[key], value)
    else:
      manifest[key] = value

def apply_32k_manifest_overrides():
  for pack_dir, _, bp_dir, rp_dir in collect_32k_packs():
    override_path = os.path.join(pack_dir, 'manifest.json')
    if not os.path.isfile(override_path):
      continue
    override = read_manifest(override_path)
    if not isinstance(override, dict):
      raise ValueError(f"Unable to read 32k manifest override: {override_path}")
    for sub_dir in (bp_dir, rp_dir):
      if not sub_dir:
        continue
      manifest_path = os.path.join(sub_dir, 'manifest.json')
      manifest = read_manifest(manifest_path)
      if not isinstance(manifest, dict):
        raise ValueError(f"Unable to read pack manifest: {manifest_path}")
      merge_manifest_override(manifest, override)
      write_manifest(manifest_path, manifest)

def normalize_realm_compatibility():
  stable_engine = [1, 26, 70]
  roots = [os.path.join(PROJECT_DIR, 'BP'), os.path.join(PROJECT_DIR, 'RP')]
  for pack_dir, _, bp_dir, rp_dir in collect_32k_packs():
    if bp_dir:
      roots.append(bp_dir)
    if rp_dir:
      roots.append(rp_dir)
  for pack_dir in roots:
    manifest_path = os.path.join(pack_dir, 'manifest.json')
    if not os.path.isfile(manifest_path):
      continue
    manifest = read_manifest(manifest_path)
    if not isinstance(manifest, dict):
      raise ValueError(f"Unable to read pack manifest: {manifest_path}")
    if 'header' not in manifest:
      continue
    manifest['format_version'] = 2
    manifest['header']['min_engine_version'] = stable_engine
    script_modules = []
    modules = manifest.get('modules', [])
    if any(module.get('type') == 'script' for module in modules):
      old_dependencies = manifest.get('dependencies', [])
      old_module_names = {dependency.get('module_name') for dependency in old_dependencies if dependency.get('module_name')}
      script_modules = [{'module_name': '@minecraft/server', 'version': '2.12.0'}]
      if '@minecraft/server-ui' in old_module_names:
        script_modules.append({'module_name': '@minecraft/server-ui', 'version': '2.4.0'})
    dependencies = manifest.get('dependencies', [])
    dependencies = [dependency for dependency in dependencies if not dependency.get('module_name', '').startswith('@minecraft/')]
    manifest['dependencies'] = dependencies + script_modules
    write_manifest(manifest_path, manifest)

  errors = []
  for root in [os.path.join(PROJECT_DIR, 'BP'), os.path.join(PROJECT_DIR, '32k packs')]:
    for script_path in glob.glob(os.path.join(root, '**', '*.js'), recursive=True):
      try:
        with open(script_path, 'r', encoding='utf-8') as script:
          source = script.read()
      except Exception as error:
        errors.append(f"{script_path}: {error}")
        continue
      if re.search(r'@minecraft/[A-Za-z0-9_-]*-beta', source):
        errors.append(f"{script_path}: beta Script API import")
  if errors:
    raise ValueError("Realm compatibility validation failed:\n" + "\n".join(errors))

  pair_errors = []
  for pack_dir, _, bp_dir, rp_dir in collect_32k_packs():
    if bp_dir and rp_dir:
      bp = read_manifest(os.path.join(bp_dir, 'manifest.json'))
      rp = read_manifest(os.path.join(rp_dir, 'manifest.json'))
      if not isinstance(bp, dict) or not isinstance(rp, dict):
        continue
      bp_uuid = str(bp.get('header', {}).get('uuid', '')).lower()
      rp_uuid = str(rp.get('header', {}).get('uuid', '')).lower()
      bp_version = bp.get('header', {}).get('version')
      rp_version = rp.get('header', {}).get('version')
      bp_dependencies = {str(dependency.get('uuid', '')).lower() for dependency in bp.get('dependencies', []) if dependency.get('uuid')}
      rp_dependencies = {str(dependency.get('uuid', '')).lower() for dependency in rp.get('dependencies', []) if dependency.get('uuid')}
      if rp_uuid not in bp_dependencies:
        pair_errors.append(f"{pack_dir}: behavior pack does not depend on its resource pack")
      if bp_version != rp_version:
        pair_errors.append(f"{pack_dir}: behavior/resource versions differ: {bp_version} != {rp_version}")
      if bp.get('header', {}).get('min_engine_version') != rp.get('header', {}).get('min_engine_version'):
        pair_errors.append(f"{pack_dir}: behavior/resource min_engine_version differ")

  bp = read_manifest(os.path.join(PROJECT_DIR, 'BP', 'manifest.json'))
  rp = read_manifest(os.path.join(PROJECT_DIR, 'RP', 'manifest.json'))
  if isinstance(bp, dict) and isinstance(rp, dict):
    bp_uuid = str(bp.get('header', {}).get('uuid', '')).lower()
    rp_uuid = str(rp.get('header', {}).get('uuid', '')).lower()
    bp_dependencies = {str(dependency.get('uuid', '')).lower() for dependency in bp.get('dependencies', []) if dependency.get('uuid')}
    rp_dependencies = {str(dependency.get('uuid', '')).lower() for dependency in rp.get('dependencies', []) if dependency.get('uuid')}
    if rp_uuid not in bp_dependencies:
      pair_errors.append("Dragon sword: behavior pack does not depend on its resource pack")
    if bp.get('header', {}).get('version') != rp.get('header', {}).get('version'):
      pair_errors.append("Dragon sword: behavior/resource versions differ")
    if bp.get('header', {}).get('min_engine_version') != rp.get('header', {}).get('min_engine_version'):
      pair_errors.append("Dragon sword: behavior/resource min_engine_version differ")
  if pair_errors:
    raise ValueError("Pack pair validation failed:\n" + "\n".join(pair_errors))

def sync_and_deploy_32k_packs(before_versions, bump_type):
  normalize_realm_compatibility()
  sync_32k_pack_versions(before_versions, bump_type)
  apply_32k_manifest_overrides()
  normalize_manifests_to_v2()
  deploy_external_packs(bump_type)

def update_32k_packs(bump_type='dev'):
  print('Updating 32k packs...')
  before_versions = snapshot_32k_versions()
  sync_and_deploy_32k_packs(before_versions, bump_type)
  print('32k packs updated and deployed successfully')

def main():
  if len(sys.argv) < 2 or sys.argv[1] not in ['major', 'minor', 'patch', 'dev', 'heads', 'structures']:
    print('Usage: python update.py [major|minor|patch|dev|heads|structures]')
    sys.exit(1)

  bump_type = sys.argv[1]

  if bump_type == 'heads':
    from Tools import update_heads
    update_heads.update_workflow()
    clean_all_pack_archives()
    sys.exit(0)

  if bump_type == 'structures':
    import subprocess
    sender = os.path.join(PROJECT_DIR, 'Tools', 'structure_sender', 'send_structures.mjs')
    sys.exit(subprocess.call(['node', sender, *sys.argv[2:]]))

  normalize_realm_compatibility()
  clean_all_pack_archives()
  build_mounts()
  build_items()
  build_other_entities()
  build_loot_tables()
  build_trades()

  bp_manifest_path = os.path.join(BP_DIR, "manifest.json")
  rp_manifest_path = os.path.join(RP_DIR, "manifest.json")
  bp_data = read_manifest(bp_manifest_path)
  rp_data = read_manifest(rp_manifest_path)
  if not bp_data or not rp_data:
    print("Error: Could not find manifest.json in BP or RP folders")
    sys.exit(1)

  old_version_str = version_to_string(bp_data['header']['version'])
  new_version_str = old_version_str

  if bump_type != 'dev':
    print(f"Old version: {old_version_str}")
    bumped = bump_version([int(x) for x in re.findall(r'\d+', old_version_str)[:3]], bump_type)
    new_version_str = version_to_string(bumped)
    bp_data['header']['version'] = version_like(bp_data['header']['version'], new_version_str)
    for module in bp_data.get('modules', []):
      if 'version' in module:
        module['version'] = version_like(module['version'], new_version_str)
    if 'dependencies' in bp_data:
      for dep in bp_data['dependencies']:
        if 'version' in dep and 'uuid' in dep and dep['uuid'] == rp_data['header']['uuid']:
          dep['version'] = version_like(dep['version'], new_version_str)
    rp_data['header']['version'] = version_like(rp_data['header']['version'], new_version_str)
    for module in rp_data.get('modules', []):
      if 'version' in module:
        module['version'] = version_like(module['version'], new_version_str)
    if 'dependencies' in rp_data:
      for dep in rp_data['dependencies']:
        if 'version' in dep and 'uuid' in dep:
          dep['version'] = version_like(dep['version'], new_version_str)
    print(f"New version: {new_version_str}")
    for data in [bp_data, rp_data]:
      if 'header' in data and 'description' in data['header']:
        data['header']['description'] = re.sub(r'v?\d+\.\d+\.\d+', f'v{new_version_str}', data['header']['description'])
    write_manifest(bp_manifest_path, bp_data)
    write_manifest(rp_manifest_path, rp_data)
    print("Updated manifest.json files")

  deploy_main_packs(bump_type)
  update_32k_packs(bump_type)
  clean_all_pack_archives()
  save_private_snapshot("Dev deploy" if bump_type == "dev" else f"{bump_type.capitalize()} release {new_version_str}")



def build_items():
  print("Building items...")
  items = ["honey_bottle.json", "suspicious_stew.json"]
  for item in items:
    source_path = os.path.join(PROJECT_DIR, "Docs", "bedrock-samples-v1.26.70.3-full", "behavior_pack", "items", item)
    if not os.path.exists(source_path): continue
    with open(source_path, "r", encoding="utf-8") as f: content = strip_json_comments(f.read())
    data = json.loads(content)
    if item == "honey_bottle.json":
      data["format_version"] = 1.1
      data["minecraft:item"]["components"]["minecraft:max_stack_size"] = 64
    elif item == "suspicious_stew.json":
      data["format_version"] = "1.1"
      data["minecraft:item"]["components"]["minecraft:max_stack_size"] = 16
      use_anim = data["minecraft:item"]["components"].get("minecraft:use_animation", {})
      if "on_use_action" in use_anim: del use_anim["on_use_action"]
      if "can_always_eat" in use_anim: del use_anim["can_always_eat"]
    out_path = os.path.join(BP_DIR, "items", item)
    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    with open(out_path, "w", encoding="utf-8") as f: json.dump(data, f, indent=2)
def build_other_entities():
  print("Building other entities...")
  ents = ["skeleton_horse.json", "strider.json", "pig.json", "wolf.json"]
  for ent in ents:
    source_path = os.path.join(PROJECT_DIR, "Docs", "bedrock-samples-v1.26.70.3-full", "behavior_pack", "entities", ent)
    if not os.path.exists(source_path): continue
    with open(source_path, "r", encoding="utf-8") as f: content = strip_json_comments(f.read())
    data = json.loads(content)
    comps = data.get("minecraft:entity", {}).get("components", {})
    cgs = data.get("minecraft:entity", {}).get("component_groups", {})
    if ent == "skeleton_horse.json":
      comps["minecraft:underwater_mount_breathing"] = {}
      comps["minecraft:mob_effect"] = {"mob_effect": "breath_of_the_nautilus", "ambient": True, "effect_range": 1.6, "effect_time": 2, "entity_filter": {"all_of": [{"test": "is_family", "subject": "other", "value": "player"}, {"test": "is_riding_self", "subject": "other"}]}}
      comps["minecraft:movement"] = {"value": 0.28}
      comps["minecraft:underwater_movement"] = {"value": 0.12}
      comps["minecraft:horse.jump_strength"] = {"value": 0.75}
      if "minecraft:behavior.float" in comps:
        comps["minecraft:behavior.float"]["time_under_water_to_dismount_passengers"] = 999999.0
    elif ent == "strider.json":
      comps["minecraft:mob_effect"] = {"mob_effect": "fire_resistance", "ambient": True, "effect_range": 1.6, "effect_time": 2, "entity_filter": {"all_of": [{"test": "is_family", "subject": "other", "value": "player"}, {"test": "is_riding_self", "subject": "other"}]}}
    elif ent == "pig.json":
      if "minecraft:pig_saddled" in cgs:
        cgs["minecraft:pig_saddled"]["minecraft:movement"] = {"value": 0.35}
        if "minecraft:boostable" in cgs["minecraft:pig_saddled"]:
          cgs["minecraft:pig_saddled"]["minecraft:boostable"]["speed_multiplier"] = 1.7
          cgs["minecraft:pig_saddled"]["minecraft:boostable"]["duration"] = 5.0
    elif ent == "wolf.json":
      desc = data.get("minecraft:entity", {}).get("description", {})
      if "animations" not in desc: desc["animations"] = {}
      desc["animations"]["sitting_tracker"] = "controller.animation.wolf.sitting_tracker"
      if "scripts" not in desc: desc["scripts"] = {}
      if "animate" not in desc["scripts"]: desc["scripts"]["animate"] = []
      if "sitting_tracker" not in desc["scripts"]["animate"]:
        desc["scripts"]["animate"].append("sitting_tracker")
    out_path = os.path.join(BP_DIR, "entities", ent)
    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    with open(out_path, "w", encoding="utf-8") as f: json.dump(data, f, indent=2)
def build_loot_tables():
  print("Building loot tables...")
  out_path = os.path.join(BP_DIR, "loot_tables", "chests", "ancient_city.json")
  os.makedirs(os.path.dirname(out_path), exist_ok=True)
  with open(out_path, "w", encoding="utf-8") as f: json.dump({'pools': [{'rolls': {'min': 2, 'max': 6}, 'entries': [{'type': 'item', 'name': 'minecraft:iron_ingot', 'functions': [{'function': 'set_count', 'count': {'min': 1, 'max': 5}}], 'weight': 20}, {'type': 'item', 'name': 'minecraft:arrow', 'functions': [{'function': 'set_count', 'count': {'min': 5, 'max': 15}}], 'weight': 25}, {'type': 'item', 'name': 'minecraft:bread', 'functions': [{'function': 'set_count', 'count': {'min': 2, 'max': 6}}], 'weight': 20}, {'type': 'item', 'name': 'minecraft:golden_apple', 'weight': 5}, {'type': 'item', 'name': 'minecraft:bone', 'functions': [{'function': 'set_count', 'count': {'min': 4, 'max': 6}}], 'weight': 30}]}]}, f, indent=2)
  out_path = os.path.join(BP_DIR, "loot_tables", "chests", "ancient_city_ice_box.json")
  os.makedirs(os.path.dirname(out_path), exist_ok=True)
  with open(out_path, "w", encoding="utf-8") as f: json.dump({'pools': [{'rolls': {'min': 2, 'max': 6}, 'entries': [{'type': 'item', 'name': 'minecraft:iron_ingot', 'functions': [{'function': 'set_count', 'count': {'min': 1, 'max': 5}}], 'weight': 20}, {'type': 'item', 'name': 'minecraft:arrow', 'functions': [{'function': 'set_count', 'count': {'min': 5, 'max': 15}}], 'weight': 25}, {'type': 'item', 'name': 'minecraft:bread', 'functions': [{'function': 'set_count', 'count': {'min': 2, 'max': 6}}], 'weight': 20}, {'type': 'item', 'name': 'minecraft:golden_apple', 'weight': 5}, {'type': 'item', 'name': 'minecraft:bone', 'functions': [{'function': 'set_count', 'count': {'min': 4, 'max': 6}}], 'weight': 30}]}]}, f, indent=2)
  out_path = os.path.join(BP_DIR, "loot_tables", "chests", "bastion_other.json")
  os.makedirs(os.path.dirname(out_path), exist_ok=True)
  with open(out_path, "w", encoding="utf-8") as f: json.dump({'pools': [{'rolls': {'min': 2, 'max': 6}, 'entries': [{'type': 'item', 'name': 'minecraft:iron_ingot', 'functions': [{'function': 'set_count', 'count': {'min': 1, 'max': 5}}], 'weight': 20}, {'type': 'item', 'name': 'minecraft:arrow', 'functions': [{'function': 'set_count', 'count': {'min': 5, 'max': 15}}], 'weight': 25}, {'type': 'item', 'name': 'minecraft:bread', 'functions': [{'function': 'set_count', 'count': {'min': 2, 'max': 6}}], 'weight': 20}, {'type': 'item', 'name': 'minecraft:golden_apple', 'weight': 5}, {'type': 'item', 'name': 'minecraft:bone', 'functions': [{'function': 'set_count', 'count': {'min': 4, 'max': 6}}], 'weight': 30}]}]}, f, indent=2)
  out_path = os.path.join(BP_DIR, "loot_tables", "chests", "bastion_treasure.json")
  os.makedirs(os.path.dirname(out_path), exist_ok=True)
  with open(out_path, "w", encoding="utf-8") as f: json.dump({'pools': [{'rolls': {'min': 2, 'max': 6}, 'entries': [{'type': 'item', 'name': 'minecraft:iron_ingot', 'functions': [{'function': 'set_count', 'count': {'min': 1, 'max': 5}}], 'weight': 20}, {'type': 'item', 'name': 'minecraft:arrow', 'functions': [{'function': 'set_count', 'count': {'min': 5, 'max': 15}}], 'weight': 25}, {'type': 'item', 'name': 'minecraft:bread', 'functions': [{'function': 'set_count', 'count': {'min': 2, 'max': 6}}], 'weight': 20}, {'type': 'item', 'name': 'minecraft:golden_apple', 'weight': 5}, {'type': 'item', 'name': 'minecraft:bone', 'functions': [{'function': 'set_count', 'count': {'min': 4, 'max': 6}}], 'weight': 30}]}]}, f, indent=2)
  out_path = os.path.join(BP_DIR, "loot_tables", "chests", "desert_pyramid.json")
  os.makedirs(os.path.dirname(out_path), exist_ok=True)
  with open(out_path, "w", encoding="utf-8") as f: json.dump({'pools': [{'rolls': {'min': 2, 'max': 6}, 'entries': [{'type': 'item', 'name': 'minecraft:iron_ingot', 'functions': [{'function': 'set_count', 'count': {'min': 1, 'max': 5}}], 'weight': 20}, {'type': 'item', 'name': 'minecraft:arrow', 'functions': [{'function': 'set_count', 'count': {'min': 5, 'max': 15}}], 'weight': 25}, {'type': 'item', 'name': 'minecraft:bread', 'functions': [{'function': 'set_count', 'count': {'min': 2, 'max': 6}}], 'weight': 20}, {'type': 'item', 'name': 'minecraft:golden_apple', 'weight': 5}, {'type': 'item', 'name': 'minecraft:rotten_flesh', 'functions': [{'function': 'set_count', 'count': {'min': 3, 'max': 7}}], 'weight': 30}]}]}, f, indent=2)
  out_path = os.path.join(BP_DIR, "loot_tables", "chests", "jungle_temple.json")
  os.makedirs(os.path.dirname(out_path), exist_ok=True)
  with open(out_path, "w", encoding="utf-8") as f: json.dump({'pools': [{'rolls': {'min': 2, 'max': 6}, 'entries': [{'type': 'item', 'name': 'minecraft:iron_ingot', 'functions': [{'function': 'set_count', 'count': {'min': 1, 'max': 5}}], 'weight': 20}, {'type': 'item', 'name': 'minecraft:arrow', 'functions': [{'function': 'set_count', 'count': {'min': 5, 'max': 15}}], 'weight': 25}, {'type': 'item', 'name': 'minecraft:bread', 'functions': [{'function': 'set_count', 'count': {'min': 2, 'max': 6}}], 'weight': 20}, {'type': 'item', 'name': 'minecraft:golden_apple', 'weight': 5}, {'type': 'item', 'name': 'minecraft:bone', 'functions': [{'function': 'set_count', 'count': {'min': 4, 'max': 6}}], 'weight': 30}]}]}, f, indent=2)
  out_path = os.path.join(BP_DIR, "loot_tables", "entities", "wither_boss.json")
  os.makedirs(os.path.dirname(out_path), exist_ok=True)
  with open(out_path, "w", encoding="utf-8") as f: json.dump({'pools': [{'rolls': 1, 'entries': [{'type': 'item', 'name': 'minecraft:nether_star', 'weight': 1}]}, {'rolls': 1, 'entries': [{'type': 'item', 'name': 'minecraft:bone_block', 'weight': 1}]}, {'rolls': 1, 'conditions': [{'condition': 'random_chance', 'chance': 0.5}], 'entries': [{'type': 'item', 'name': 'minecraft:ominous_bottle', 'weight': 1, 'functions': [{'function': 'set_data', 'data': {'min': 2, 'max': 4}}]}]}]}, f, indent=2)
def build_trades():
  print("Building trades...")
  source_path = os.path.join(PROJECT_DIR, "Docs", "bedrock-samples-v1.26.70.3-full", "behavior_pack", "trading", "armorer_trades.json")
  if os.path.exists(source_path):
    with open(source_path, "r", encoding="utf-8") as f: data = json.loads(strip_json_comments(f.read()))
    if 4 < len(data["tiers"]):
      data["tiers"][4] = {'trades': [{'wants': [{'item': 'minecraft:emerald', 'quantity': 32}, {'item': 'minecraft:heavy_core', 'quantity': 1}], 'gives': [{'item': 'minecraft:diamond_chestplate', 'quantity': 1, 'functions': [{'function': 'enchant_randomly'}]}]}, {'wants': [{'item': 'minecraft:emerald', 'quantity': 32}, {'item': 'minecraft:heavy_core', 'quantity': 1}], 'gives': [{'item': 'minecraft:diamond_chestplate', 'quantity': 1, 'functions': [{'function': 'enchant_randomly'}]}]}]}
    else:
      data["tiers"].append({'trades': [{'wants': [{'item': 'minecraft:emerald', 'quantity': 32}, {'item': 'minecraft:heavy_core', 'quantity': 1}], 'gives': [{'item': 'minecraft:diamond_chestplate', 'quantity': 1, 'functions': [{'function': 'enchant_randomly'}]}]}, {'wants': [{'item': 'minecraft:emerald', 'quantity': 32}, {'item': 'minecraft:heavy_core', 'quantity': 1}], 'gives': [{'item': 'minecraft:diamond_chestplate', 'quantity': 1, 'functions': [{'function': 'enchant_randomly'}]}]}]})
    out_path = os.path.join(BP_DIR, "trading", "armorer_trades.json")
    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    with open(out_path, "w", encoding="utf-8") as f: json.dump(data, f, indent=2)
  source_path = os.path.join(PROJECT_DIR, "Docs", "bedrock-samples-v1.26.70.3-full", "behavior_pack", "trading", "cleric_trades.json")
  if os.path.exists(source_path):
    with open(source_path, "r", encoding="utf-8") as f: data = json.loads(strip_json_comments(f.read()))
    if 3 < len(data["tiers"]):
      data["tiers"][3] = {'groups': [{'num_to_select': -1, 'trades': [{'wants': [{'choice': [{'quantity': {'min': 3, 'max': 11}, 'item': 'minecraft:emerald', 'functions': []}]}], 'gives': [{'choice': [{'item': 'minecraft:experience_bottle', 'functions': []}]}]}, {'wants': [{'item': 'minecraft:emerald', 'quantity': 16}, {'item': 'minecraft:ominous_bottle', 'quantity': 1}], 'gives': [{'item': 'minecraft:slime_ball', 'quantity': 12}]}]}], 'total_exp_required': 3}
    else:
      data["tiers"].append({'groups': [{'num_to_select': -1, 'trades': [{'wants': [{'choice': [{'quantity': {'min': 3, 'max': 11}, 'item': 'minecraft:emerald', 'functions': []}]}], 'gives': [{'choice': [{'item': 'minecraft:experience_bottle', 'functions': []}]}]}, {'wants': [{'item': 'minecraft:emerald', 'quantity': 16}, {'item': 'minecraft:ominous_bottle', 'quantity': 1}], 'gives': [{'item': 'minecraft:slime_ball', 'quantity': 12}]}]}], 'total_exp_required': 3})
    out_path = os.path.join(BP_DIR, "trading", "cleric_trades.json")
    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    with open(out_path, "w", encoding="utf-8") as f: json.dump(data, f, indent=2)
  source_path = os.path.join(PROJECT_DIR, "Docs", "bedrock-samples-v1.26.70.3-full", "behavior_pack", "trading", "farmer_trades.json")
  if os.path.exists(source_path):
    with open(source_path, "r", encoding="utf-8") as f: data = json.loads(strip_json_comments(f.read()))
    if 0 < len(data["tiers"]):
      data["tiers"][0] = {'groups': [{'num_to_select': -1, 'trades': [{'wants': [{'choice': [{'quantity': {'min': 18, 'max': 22}, 'item': 'minecraft:wheat', 'functions': []}]}], 'gives': [{'choice': [{'item': 'minecraft:emerald', 'functions': []}]}]}, {'wants': [{'choice': [{'quantity': {'min': 15, 'max': 19}, 'item': 'minecraft:potato', 'functions': []}]}], 'gives': [{'choice': [{'item': 'minecraft:emerald', 'functions': []}]}]}, {'wants': [{'choice': [{'quantity': {'min': 15, 'max': 19}, 'item': 'minecraft:carrot', 'functions': []}]}], 'gives': [{'choice': [{'item': 'minecraft:emerald', 'functions': []}]}]}, {'wants': [{'choice': [{'item': 'minecraft:emerald', 'functions': []}]}], 'gives': [{'choice': [{'quantity': {'min': 2, 'max': 4}, 'item': 'minecraft:bread', 'functions': []}]}]}]}, {'num_to_select': -1, 'trades': [{'wants': [{'item': 'minecraft:wheat', 'quantity': 64}], 'gives': [{'item': 'minecraft:emerald', 'quantity': 1}]}]}], 'total_exp_required': 0}
    else:
      data["tiers"].append({'groups': [{'num_to_select': -1, 'trades': [{'wants': [{'choice': [{'quantity': {'min': 18, 'max': 22}, 'item': 'minecraft:wheat', 'functions': []}]}], 'gives': [{'choice': [{'item': 'minecraft:emerald', 'functions': []}]}]}, {'wants': [{'choice': [{'quantity': {'min': 15, 'max': 19}, 'item': 'minecraft:potato', 'functions': []}]}], 'gives': [{'choice': [{'item': 'minecraft:emerald', 'functions': []}]}]}, {'wants': [{'choice': [{'quantity': {'min': 15, 'max': 19}, 'item': 'minecraft:carrot', 'functions': []}]}], 'gives': [{'choice': [{'item': 'minecraft:emerald', 'functions': []}]}]}, {'wants': [{'choice': [{'item': 'minecraft:emerald', 'functions': []}]}], 'gives': [{'choice': [{'quantity': {'min': 2, 'max': 4}, 'item': 'minecraft:bread', 'functions': []}]}]}]}, {'num_to_select': -1, 'trades': [{'wants': [{'item': 'minecraft:wheat', 'quantity': 64}], 'gives': [{'item': 'minecraft:emerald', 'quantity': 1}]}]}], 'total_exp_required': 0})
    out_path = os.path.join(BP_DIR, "trading", "farmer_trades.json")
    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    with open(out_path, "w", encoding="utf-8") as f: json.dump(data, f, indent=2)
  source_path = os.path.join(PROJECT_DIR, "Docs", "bedrock-samples-v1.26.70.3-full", "behavior_pack", "trading", "fletcher_trades.json")
  if os.path.exists(source_path):
    with open(source_path, "r", encoding="utf-8") as f: data = json.loads(strip_json_comments(f.read()))
    if 1 < len(data["tiers"]):
      data["tiers"][1] = {'groups': [{'num_to_select': -1, 'trades': [{'wants': [{'choice': [{'quantity': {'min': 10, 'max': 10}, 'item': 'minecraft:gravel', 'functions': []}]}, {'choice': [{'item': 'minecraft:emerald', 'functions': []}]}], 'gives': [{'choice': [{'quantity': {'min': 6, 'max': 10}, 'item': 'minecraft:flint', 'functions': []}]}]}, {'wants': [{'choice': [{'quantity': {'min': 2, 'max': 3}, 'item': 'minecraft:emerald', 'functions': []}]}], 'gives': [{'choice': [{'item': 'minecraft:bow', 'functions': []}]}]}]}, {'num_to_select': -1, 'trades': [{'wants': [{'item': 'minecraft:emerald', 'quantity': 12}, {'item': 'minecraft:phantom_membrane', 'quantity': 1}], 'gives': [{'item': 'minecraft:arrow', 'quantity': 64, 'functions': [{'function': 'set_data', 'data': 17}]}]}]}], 'total_exp_required': 1}
    else:
      data["tiers"].append({'groups': [{'num_to_select': -1, 'trades': [{'wants': [{'choice': [{'quantity': {'min': 10, 'max': 10}, 'item': 'minecraft:gravel', 'functions': []}]}, {'choice': [{'item': 'minecraft:emerald', 'functions': []}]}], 'gives': [{'choice': [{'quantity': {'min': 6, 'max': 10}, 'item': 'minecraft:flint', 'functions': []}]}]}, {'wants': [{'choice': [{'quantity': {'min': 2, 'max': 3}, 'item': 'minecraft:emerald', 'functions': []}]}], 'gives': [{'choice': [{'item': 'minecraft:bow', 'functions': []}]}]}]}, {'num_to_select': -1, 'trades': [{'wants': [{'item': 'minecraft:emerald', 'quantity': 12}, {'item': 'minecraft:phantom_membrane', 'quantity': 1}], 'gives': [{'item': 'minecraft:arrow', 'quantity': 64, 'functions': [{'function': 'set_data', 'data': 17}]}]}]}], 'total_exp_required': 1})
    out_path = os.path.join(BP_DIR, "trading", "fletcher_trades.json")
    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    with open(out_path, "w", encoding="utf-8") as f: json.dump(data, f, indent=2)
  source_path = os.path.join(PROJECT_DIR, "Docs", "bedrock-samples-v1.26.70.3-full", "behavior_pack", "trading", "librarian_trades.json")
  if os.path.exists(source_path):
    with open(source_path, "r", encoding="utf-8") as f: data = json.loads(strip_json_comments(f.read()))
    if 4 < len(data["tiers"]):
      data["tiers"][4] = {'trades': [{'wants': [{'item': 'minecraft:emerald', 'quantity': {'min': 5, 'max': 64}}, {'item': 'minecraft:book', 'quantity': 1}], 'gives': [{'item': 'minecraft:enchanted_book', 'functions': [{'function': 'enchant_book_for_trading', 'base_cost': 2, 'base_random_cost': 5, 'per_level_random_cost': 10, 'per_level_cost': 3}]}]}, {'wants': [{'item': 'minecraft:emerald', 'quantity': 24}, {'item': 'minecraft:trial_key', 'quantity': 1}], 'gives': [{'item': 'minecraft:enchanted_book', 'quantity': 1, 'functions': [{'function': 'specific_enchants', 'enchants': ['mending']}]}]}]}
    else:
      data["tiers"].append({'trades': [{'wants': [{'item': 'minecraft:emerald', 'quantity': {'min': 5, 'max': 64}}, {'item': 'minecraft:book', 'quantity': 1}], 'gives': [{'item': 'minecraft:enchanted_book', 'functions': [{'function': 'enchant_book_for_trading', 'base_cost': 2, 'base_random_cost': 5, 'per_level_random_cost': 10, 'per_level_cost': 3}]}]}, {'wants': [{'item': 'minecraft:emerald', 'quantity': 24}, {'item': 'minecraft:trial_key', 'quantity': 1}], 'gives': [{'item': 'minecraft:enchanted_book', 'quantity': 1, 'functions': [{'function': 'specific_enchants', 'enchants': ['mending']}]}]}]})
    out_path = os.path.join(BP_DIR, "trading", "librarian_trades.json")
    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    with open(out_path, "w", encoding="utf-8") as f: json.dump(data, f, indent=2)
  source_path = os.path.join(PROJECT_DIR, "Docs", "bedrock-samples-v1.26.70.3-full", "behavior_pack", "trading", "stone_mason_trades.json")
  if os.path.exists(source_path):
    with open(source_path, "r", encoding="utf-8") as f: data = json.loads(strip_json_comments(f.read()))
    if 2 < len(data["tiers"]):
      data["tiers"][2] = {'groups': [{'num_to_select': -1, 'trades': [{'wants': [{'choice': [{'quantity': {'min': 16, 'max': 21}, 'item': 'minecraft:stone:1', 'functions': []}]}], 'gives': [{'choice': [{'item': 'minecraft:emerald', 'functions': []}]}]}, {'wants': [{'choice': [{'quantity': {'min': 16, 'max': 21}, 'item': 'minecraft:stone:5', 'functions': []}]}], 'gives': [{'choice': [{'item': 'minecraft:emerald', 'functions': []}]}]}, {'wants': [{'choice': [{'quantity': {'min': 16, 'max': 21}, 'item': 'minecraft:stone:3', 'functions': []}]}], 'gives': [{'choice': [{'item': 'minecraft:emerald', 'functions': []}]}]}, {'wants': [{'choice': [{'quantity': {'max': 2}, 'item': 'minecraft:emerald', 'functions': []}]}], 'gives': [{'choice': [{'quantity': {'min': 4, 'max': 4}, 'item': 'minecraft:stone:2', 'functions': []}]}]}, {'wants': [{'choice': [{'quantity': {'max': 2}, 'item': 'minecraft:emerald', 'functions': []}]}], 'gives': [{'choice': [{'quantity': {'min': 4, 'max': 4}, 'item': 'minecraft:stone:6', 'functions': []}]}]}, {'wants': [{'choice': [{'quantity': {'max': 2}, 'item': 'minecraft:emerald', 'functions': []}]}], 'gives': [{'choice': [{'quantity': {'min': 4, 'max': 4}, 'item': 'minecraft:stone:4', 'functions': []}]}]}]}], 'total_exp_required': 2, 'trades': [{'wants': [{'item': 'minecraft:echo_shard', 'quantity': 1}], 'gives': [{'item': 'minecraft:quartz_block', 'quantity': 64, 'functions': [{'function': 'set_data', 'data': 1}]}]}]}
    else:
      data["tiers"].append({'groups': [{'num_to_select': -1, 'trades': [{'wants': [{'choice': [{'quantity': {'min': 16, 'max': 21}, 'item': 'minecraft:stone:1', 'functions': []}]}], 'gives': [{'choice': [{'item': 'minecraft:emerald', 'functions': []}]}]}, {'wants': [{'choice': [{'quantity': {'min': 16, 'max': 21}, 'item': 'minecraft:stone:5', 'functions': []}]}], 'gives': [{'choice': [{'item': 'minecraft:emerald', 'functions': []}]}]}, {'wants': [{'choice': [{'quantity': {'min': 16, 'max': 21}, 'item': 'minecraft:stone:3', 'functions': []}]}], 'gives': [{'choice': [{'item': 'minecraft:emerald', 'functions': []}]}]}, {'wants': [{'choice': [{'quantity': {'max': 2}, 'item': 'minecraft:emerald', 'functions': []}]}], 'gives': [{'choice': [{'quantity': {'min': 4, 'max': 4}, 'item': 'minecraft:stone:2', 'functions': []}]}]}, {'wants': [{'choice': [{'quantity': {'max': 2}, 'item': 'minecraft:emerald', 'functions': []}]}], 'gives': [{'choice': [{'quantity': {'min': 4, 'max': 4}, 'item': 'minecraft:stone:6', 'functions': []}]}]}, {'wants': [{'choice': [{'quantity': {'max': 2}, 'item': 'minecraft:emerald', 'functions': []}]}], 'gives': [{'choice': [{'quantity': {'min': 4, 'max': 4}, 'item': 'minecraft:stone:4', 'functions': []}]}]}]}], 'total_exp_required': 2, 'trades': [{'wants': [{'item': 'minecraft:echo_shard', 'quantity': 1}], 'gives': [{'item': 'minecraft:quartz_block', 'quantity': 64, 'functions': [{'function': 'set_data', 'data': 1}]}]}]})
    out_path = os.path.join(BP_DIR, "trading", "stone_mason_trades.json")
    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    with open(out_path, "w", encoding="utf-8") as f: json.dump(data, f, indent=2)

if __name__ == '__main__':
  main()
