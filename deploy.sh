#!/usr/bin/env bash
set -euo pipefail
umask 077

usage() {
  cat <<'USAGE'
用法：bash deploy.sh [域名] [--require-access-key] [--env-file 文件] [--override Compose文件]
首次运行可按提示输入域名，或直接指定域名。默认公开连接、凭邀请注册。
--require-access-key  首次部署时生成实例访问密钥
--env-file           部署配置，默认位于仓库根目录的 .env.hosted
--override           叠加自定义 Compose 文件，例如更改入口端口
再次运行 bash deploy.sh 将复用配置并启动或更新服务。
USAGE
}

fail() { printf '部署未完成：%s\n' "$*" >&2; exit 1; }
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
env_file="$root/.env.hosted"
override=
domain=
private=false
while (($#)); do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    --require-access-key) private=true ;;
    --env-file|--override)
      [[ $# -gt 1 && -n "$2" && "$2" != -* ]] || fail "$1 需要文件路径"
      if [[ $1 == --env-file ]]; then env_file=$2; else override=$2; fi
      shift ;;
    -*) fail "未知选项 $1，请运行 bash deploy.sh --help" ;;
    *) [[ -z $domain ]] || fail "只能指定一个域名"; domain=$1 ;;
  esac
  shift
done

# Keep instance configuration and media credentials scoped to the selected deployment file.
for variable in ${!IM_@}; do unset "$variable"; done
unset LIVEKIT_API_KEY LIVEKIT_API_SECRET
compose_files=(-f "$root/infrastructure/self-hosted/compose.yaml")
if [[ -n $override ]]; then
  [[ -f $override ]] || fail "找不到 Compose 覆盖文件 $override"
  compose_files+=(-f "$override")
fi
compose_args=(--env-file "$env_file" "${compose_files[@]}")
compose() { docker compose "${compose_args[@]}" "$@"; }
command -v docker >/dev/null || fail '请安装 Docker 和 Docker Compose 后重试。'
docker compose version >/dev/null || fail '请安装 Docker Compose 插件。'
docker info --format '{{.ServerVersion}}' >/dev/null || fail '请启动 Docker 并确认当前账号可以访问 Docker 引擎。'

if [[ ! -f $env_file ]]; then
  [[ ! -e $env_file && ! -L $env_file ]] || fail "配置路径不是可用的普通文件：$env_file"
  # Stage beside the destination. Publishing via hard link never overwrites a concurrent install.
  staging=$(mktemp -d -- "${env_file}.setup.XXXXXXXX")
  trap 'rm -f -- "$staging/config" "$staging/credentials"; rmdir -- "$staging"' EXIT
  : >"$staging/config"
  project=$(docker compose --env-file "$staging/config" "${compose_files[@]}" config --no-interpolate --environment |
    awk '/^COMPOSE_PROJECT_NAME=/ {sub(/^[^=]*=/, ""); sub(/\r$/, ""); print}')
  [[ -n $project ]] || fail '无法确定 Compose 项目名。'
  volumes=$(docker volume ls -q --filter "label=com.docker.compose.project=$project")
  [[ -z $volumes ]] || fail "项目 $project 已有数据卷。请从备份恢复原配置，或用 --env-file 指定原配置文件。"
  if [[ -z $domain ]]; then
    printf '输入已指向本机的域名（例如 chat.example.org）：' >&2
    IFS= read -r domain || fail '首次部署需要域名，例如 bash deploy.sh chat.example.org'
    domain=${domain%$'\r'}
    if [[ $private == false ]]; then
      printf '连接服务器需要访问密钥吗？[y/N] ' >&2
      IFS= read -r answer || fail '请选择连接方式，或在命令中直接指定域名。'
      answer=${answer%$'\r'}
      case "$answer" in [yY]|[yY][eE][sS]) private=true ;; ''|[nN]|[nN][oO]) ;; *) fail '请输入 y 或 n 后重试。' ;; esac
    fi
  fi
  hostname_pattern='^([a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,63}$'
  [[ ${#domain} -le 253 && $domain =~ $hostname_pattern ]] || fail '请输入完整域名，不含 https://、端口或路径。'
  printf '正在构建配置生成器…\n'
  image=$(docker build --quiet --target api -f "$root/infrastructure/self-hosted/Dockerfile" "$root")
  generate=(node scripts/configure-self-hosted.mjs "$domain" -)
  if [[ $private == true ]]; then generate+=(--require-access-key); fi
  if ! docker run --rm --network none --log-driver none "$image" "${generate[@]}" >"$staging/config" 2>"$staging/credentials"; then
    cat "$staging/credentials" >&2
    fail '生成配置失败。'
  fi
  ln -- "$staging/config" "$env_file" || fail "无法保存新配置，请检查目标文件和目录：$env_file"
  printf '配置已保存至 %s。管理账号为 admin，请立即将以下首次凭据保存到密码管理器。\n' "$env_file"
  cat "$staging/credentials"
  rm -f -- "$staging/config" "$staging/credentials"
  rmdir -- "$staging"
  trap - EXIT
fi

compose config --quiet
# Read the resolved settings using Compose's own dotenv parser.
settings=$(compose config --environment | awk '
  {sub(/\r$/, "")}
  /^IM_DOMAIN=/ {sub(/^[^=]*=/, ""); domain=$0}
  /^IM_INSTANCE_ACCESS_KEY_SHA256=/ {sub(/^[^=]*=/, ""); keyed=length($0)>0}
  /^COMPOSE_PROJECT_NAME=/ {sub(/^[^=]*=/, ""); project=$0}
  END {print domain, keyed ? "key" : "public", project}')
read -r configured_domain connection project <<< "$settings"
[[ -n $configured_domain && -n $project ]] || fail "配置缺少域名或 Compose 项目名：$env_file"
[[ -z $domain || $domain == "$configured_domain" ]] || fail "现有配置使用 $configured_domain，请核对域名和配置文件。"
[[ $private == false || $connection == key ]] || fail '现有实例采用公开访问。请按自托管指南设置连接密钥后重试。'
compose_args+=(--project-name "$project")

printf '正在部署 %s，等待数据库迁移与 API 健康检查…\n' "$configured_domain"
if ! compose up -d --build --wait; then
  printf '配置已保留。在 Bash 终端（Windows 使用 Git Bash）查看日志：\ndocker compose' >&2
  printf ' %q' "${compose_args[@]}" logs --tail 80 >&2
  printf '\n' >&2
  exit 1
fi
printf '服务已启动。客户端地址：https://%s\n' "$configured_domain"
printf '管理后台：https://%s/?mode=live&section=services\n' "$configured_domain"
printf '首次使用请登录管理后台配置短信，并在浏览器确认域名的 HTTPS 可访问。\n'
printf '如果注册需要邀请，在 Bash 终端（Windows 使用 Git Bash）签发一张 24 小时内可用一次的邀请码：\ndocker compose'
printf ' %q' "${compose_args[@]}" exec api node scripts/instance.mjs issue 1 24
printf '\n'
