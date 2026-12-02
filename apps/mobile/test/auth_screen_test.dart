import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:black_hole_im/api/im_api.dart';
import 'package:black_hole_im/appearance_preferences.dart';
import 'package:black_hole_im/main.dart';
import 'package:black_hole_im/api/fixture_attachment.dart';
import 'package:file_picker/file_picker.dart' as fp;
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

import 'support/media_viewer.dart';

class _MemoryAppearancePreferences extends AppearancePreferences {
  ThemeMode mode = ThemeMode.system;
  final initialLoad = Completer<ThemeMode>();
  final savedModes = <ThemeMode>[];
  AppSkin skin = AppSkin.horizon;

  @override
  Future<AppSkin> loadSkin() async => skin;

  @override
  Future<void> saveSkin(AppSkin skin) async => this.skin = skin;

  @override
  Future<ThemeMode> load() =>
      initialLoad.isCompleted ? Future.value(mode) : initialLoad.future;

  @override
  Future<void> save(ThemeMode mode) async {
    this.mode = mode;
    savedModes.add(mode);
  }
}

class _PhoneApi extends ImApi {
  _PhoneApi({this.profile, this.includeHistory = false, bool realtime = false})
    : super(
        baseUri: Uri.parse('https://test.invalid'),
        allowFixture: profile != null,
        enableRealtime: realtime,
      );

  final String? profile;
  final bool includeHistory;
  final historyCursors = <String?>[];
  final olderPage = Completer<void>();
  int activations = 0;
  String? phone;
  String? registeredWith;
  String? loginAccount;
  int? retryAfter;
  bool inviteRequired = false;
  String? submittedInvite;

  @override
  Future<bool> requiresRegistrationInvite() async => inviteRequired;

  @override
  Future<({String id, int resendAfter})> requestSms(
    String phone, {
    String? inviteCode,
  }) async {
    this.phone = phone;
    submittedInvite = inviteCode;
    if (retryAfter != null) {
      throw ImApiError('RATE_LIMITED', status: 429, retryAfter: retryAfter);
    }
    return (id: 'test_sms_id', resendAfter: 60);
  }

  @override
  Future<void> register(
    String verificationId,
    String code,
    String username,
    String password,
  ) async {
    registeredWith = verificationId;
  }

  @override
  Future<Session> login(String account, String password) async {
    loginAccount = account;
    if (profile != null)
      return const Session('access', 'device', DeviceStatus.pending);
    throw const ImApiError('AUTH_REQUIRED');
  }

  @override
  Future<JsonObject> requireFixtureServer() async => {
    'fixture_mode': true,
    'fixture_profile': profile,
  };

  @override
  Future<JsonObject> activateFixtureDevice(Session session) async {
    activations++;
    return {'status': 'ACTIVE'};
  }

  @override
  Future<JsonObject> conversations(Session session, {String? page}) async => {
    'items': <JsonObject>[
      if (includeHistory)
        {
          'conversation_id': 'fixture_chat',
          'peer_user_id': 'usr_fixture_peer',
          'peer_username': '测试好友',
          'type': 'DIRECT',
          'encryption_mode': 'CLOUD',
          'unread_count': 3,
        },
    ],
  };

  @override
  Future<JsonObject> history(
    Session session,
    String conversation, {
    String? before,
    String? topicId,
    String? replyTo,
  }) async {
    historyCursors.add(before);
    if (before != null) await olderPage.future;
    final newest = before == null ? 100 : int.parse(before) - 1;
    return {
      'next_before_seq': before == null ? '51' : null,
      'items': List.generate(50, (index) {
        final seq = newest - index;
        return {
          'message_id': 'message_$seq',
          'sender_user_id': 'usr_fixture_peer',
          'seq': '$seq',
          'committed_at': '2026-11-30T08:00:00Z',
          'cloud_content': '消息 $seq',
        };
      }),
    };
  }

  @override
  Future<void> markRead(
    Session session,
    String conversation,
    String seq,
  ) async {}

  @override
  Future<JsonObject> userProfile(Session session, {String? user}) async => {
    'user_id': 'usr_fixture_peer',
    'username': 'fixture_peer',
    'display_name': '测试好友',
    'bio': '明早确认设计稿。',
    'avatar_png': null,
  };

  @override
  Future<JsonObject> devices(Session session, {String? page}) async => {
    'items': [
      {'device_id': 'device', 'device_name': '联调设备', 'status': 'ACTIVE'},
    ],
  };
}

final class _PickedMedia extends fp.PlatformFile {
  _PickedMedia(this.name);
  @override
  final String name;
  @override
  Uri get uri => Uri.parse('memory:$name');
  @override
  Future<int> length() async => 3;
  @override
  Future<Uint8List> readAsBytes() async => Uint8List.fromList([1, 2, 3]);
  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

class _AlbumPicker extends fp.FilePickerPlatform {
  List<String> names = [];
  @override
  Future<List<fp.PlatformFile>> pickFiles({
    String? dialogTitle,
    String? initialDirectory,
    fp.FileType type = fp.FileType.any,
    List<String>? allowedExtensions,
    Function(fp.FilePickerStatus)? onFileLoading,
    int compressionQuality = 0,
    fp.AndroidOptions androidOptions = const fp.AndroidOptions(),
    fp.DarwinOptions darwinOptions = const fp.DarwinOptions(),
    fp.WindowsOptions windowsOptions = const fp.WindowsOptions(),
    fp.LinuxOptions linuxOptions = const fp.LinuxOptions(),
    fp.WebOptions webOptions = const fp.WebOptions(),
  }) async {
    expect(type, fp.FileType.media);
    return names.map(_PickedMedia.new).toList();
  }
}

class _AlbumApi extends _PhoneApi {
  _AlbumApi() : super(profile: 'development', includeHistory: true);
  final uploads = <String>[];
  final drafts = <JsonObject>[];
  @override
  Future<JsonObject> history(
    Session session,
    String conversation, {
    String? before,
    String? topicId,
    String? replyTo,
  }) async => {'items': []};
  @override
  Future<JsonObject> uploadAttachment(
    Session session,
    String conversation,
    Uint8List plain,
    String filename, {
    AttachmentProgress? onProgress,
    Uint8List? poster,
    int? voiceDurationMs,
    required String encryptionMode,
  }) async {
    uploads.add(filename);
    return {
      'id': 'blob-${uploads.length}',
      ...(await sealFixtureAttachment(plain, filename)).metadata,
    };
  }

  @override
  Future<JsonObject> sendFixture(
    Session session,
    JsonObject body, {
    String? scope,
  }) async {
    drafts.add(body);
    if (drafts.length == 1) throw const ImApiError('NETWORK');
    return {'message_id': 'album'};
  }
}

class _OwnProfileApi extends _PhoneApi {
  _OwnProfileApi() : super(profile: 'development');

  final _profile = <String, Object?>{
    'user_id': 'user_self',
    'username': 'self',
    'display_name': '初始名称',
    'bio': '',
  };

  @override
  Future<JsonObject> userProfile(Session session, {String? user}) async => {
    ..._profile,
  };

  @override
  Future<JsonObject> updateProfile(Session session, JsonObject patch) async {
    _profile.addAll(patch);
    return {..._profile};
  }
}

class _ContactSearchApi extends _PhoneApi {
  _ContactSearchApi() : super(profile: 'development');

  final searches = <String, Completer<JsonObject>>{};
  final contactPages = <String?>[];
  final openedChats = <String>[];
  final accepted = <String>[];
  final acceptPending = Completer<void>();

  @override
  Future<JsonObject> contacts(Session session, {String? page}) async {
    contactPages.add(page);
    return {
      'items': [
        {'user_id': 'user_contact1', 'display_name': '已有联系人甲'},
        if (page != null)
          {'user_id': 'user_contact2', 'display_name': '分页联系人乙'},
      ],
      if (page == null) 'next_page_token': 'page_2',
    };
  }

  @override
  Future<String> openDirect(
    Session session,
    String peer, {
    String encryptionMode = 'CLOUD',
  }) async {
    openedChats.add(peer);
    return 'fixture_chat';
  }

  @override
  Future<JsonObject> searchUser(Session session, String account) =>
      (searches[account] = Completer<JsonObject>()).future;

  @override
  Future<JsonObject> requests(
    Session session, {
    String? page,
    bool outgoing = false,
  }) async => {
    'items': [
      if (!outgoing && page == null)
        {'request_id': 'first_request', 'sender_username': 'Alice'}
      else if (!outgoing && !accepted.contains('second_request'))
        {'request_id': 'second_request', 'sender_username': 'Bob'},
    ],
    if (!outgoing && page == null && !accepted.contains('second_request'))
      'next_page_token': 'older',
  };

  @override
  Future<void> decideRequest(Session session, String id, bool accept) {
    if (accept) accepted.add(id);
    return acceptPending.future;
  }

  void completeSearch(String account) {
    searches[account]!.complete({
      'items': [
        {
          'user_id': 'user_$account',
          'username': account,
          'display_name': '搜索结果 $account',
        },
      ],
    });
  }
}

class _IncomingCallApi extends _PhoneApi {
  _IncomingCallApi() : super(profile: 'development', realtime: true);

  final actions = <String>[];
  JsonObject? call = {
    'id': 'call_widget',
    'title': '林夕',
    'direction': 'INCOMING',
    'kind': 'DIRECT',
    'state': 'RINGING',
    'participation': 'INVITED',
    'media_mode': 'VIDEO',
    'is_this_device': false,
    'generation': 1,
  };

  @override
  Future<JsonObject> activeCall(
    Session session, {
    String? conversation,
  }) async => {'enabled': true, 'call': call};

  @override
  Future<JsonObject> callAction(
    Session session,
    String id,
    String request,
    String action, {
    String? user,
  }) async {
    actions.add(action);
    final next = {...?call};
    switch (action) {
      case 'ACCEPT':
        return call = {
          ...next,
          'state': 'CONNECTING',
          'participation': 'JOINING',
          'is_this_device': true,
        };
      case 'END':
        call = null;
        return {...next, 'state': 'ENDED'};
      default:
        throw StateError('Unexpected call action');
    }
  }

  @override
  Future<JsonObject> callMediaToken(Session session, String call) async =>
      throw const ImApiError('CALL_MEDIA_PENDING');
}

class _CloudGroupCallApi extends _IncomingCallApi {
  _CloudGroupCallApi({this.callsEnabled = true}) {
    call = null;
  }

  final bool callsEnabled;

  @override
  Future<JsonObject> activeCall(
    Session session, {
    String? conversation,
  }) async => {'enabled': callsEnabled, 'call': call};

  @override
  Future<JsonObject> conversations(Session session, {String? page}) async => {
    'items': [
      {
        'conversation_id': 'conv_direct_cloud',
        'peer_user_id': 'usr_cloud_peer',
        'peer_username': '联调联系人',
        'type': 'DIRECT',
        'encryption_mode': 'CLOUD',
      },
      {
        'conversation_id': 'conv_cloud',
        'group_id': 'grp_cloud',
        'group_name': '联调群',
        'type': 'GROUP',
        'encryption_mode': 'CLOUD',
        'role': 'OWNER',
        'can_send': true,
      },
    ],
  };

  @override
  Future<JsonObject> groupDetail(Session session, String group) async => {
    'group_id': group,
    'name': '联调群',
    'type': 'GROUP',
    'role': 'OWNER',
  };

  @override
  Future<JsonObject> groupMembers(Session session, String group) async => {
    'items': [
      {'username': 'Alice'},
      {'username': 'Bob'},
    ],
  };
}

class _SharePolicyApi extends _CloudGroupCallApi {
  JsonObject? forwarded;
  @override
  Future<JsonObject> groupDetail(Session session, String group) async => {
    ...await super.groupDetail(session, group),
    'media_allow_download': false,
    'media_share_targets': ['DIRECT', 'GROUP'],
  };
  @override
  Future<JsonObject> contacts(Session session, {String? page}) async => {
    'items': [],
  };
  @override
  Future<JsonObject> history(
    Session session,
    String conversation, {
    String? before,
    String? topicId,
    String? replyTo,
  }) async => {
    'items': [
      {
        'message_id': 'album',
        'seq': '1',
        'sender_user_id': 'usr_fixture_peer',
        'content_state': 'AVAILABLE',
        'encryption_mode': 'CLOUD',
        'attachment_ids': ['video'],
        'media_allow_download': true,
        'media_share_targets': ['DIRECT', 'CHANNEL'],
        'cloud_content':
            albumMarker +
            jsonEncode({
              'caption': '山色',
              'items': [
                {
                  'id': 'video',
                  'name': 'sample.mp4',
                  'size': 16,
                  'key': base64Encode(Uint8List(32)),
                  'nonce': base64Encode(Uint8List(12)),
                },
              ],
            }),
      },
    ],
  };
  @override
  Future<JsonObject> forwardMedia(
    Session session, {
    required String sourceMessage,
    required String target,
    required String mode,
    required String requestId,
    required String content,
    required List<String> sourceIds,
  }) async {
    forwarded = {
      'source': sourceMessage,
      'target': target,
      'mode': mode,
      'source_ids': sourceIds,
    };
    return {'message_id': 'clone-message'};
  }
}

class _GalleryHistoryApi extends _CloudGroupCallApi {
  final previewChecks = <String>[];

  @override
  Future<void> authorizeAttachmentPreview(
    Session session,
    FixtureAttachment item,
  ) async {
    previewChecks.add(item.id);
    if (!['first.jpg', 'last.jpg'].contains(item.id)) {
      throw const ImApiError('RESOURCE_NOT_FOUND', status: 404);
    }
  }

  @override
  Future<JsonObject> history(
    Session session,
    String conversation, {
    String? before,
    String? topicId,
    String? replyTo,
  }) async {
    JsonObject row(int seq, List<String> names, {bool recalled = false}) {
      final items = names
          .map(
            (name) => {
              'id': name,
              'name': name,
              'size': 99,
              'key': base64Encode(Uint8List(32)),
              'nonce': base64Encode(Uint8List(12)),
            },
          )
          .toList();
      return {
        'message_id': 'message-$seq',
        'seq': '$seq',
        'sender_user_id': 'peer',
        'content_state': recalled ? 'RECALLED' : 'AVAILABLE',
        'encryption_mode': 'CLOUD',
        'attachment_ids': names,
        'media_allow_download': seq == 1,
        'cloud_content': items.length == 1
            ? attachmentMarker + jsonEncode(items.single)
            : albumMarker + jsonEncode({'caption': '相册', 'items': items}),
      };
    }

    return {
      'items': [
        row(1, ['first.jpg']),
        row(2, ['hidden.jpg'], recalled: true),
        row(3, ['notes.txt']),
        row(4, ['last.jpg', 'clip.mp4']),
      ],
    };
  }

  @override
  Future<Uint8List> downloadFixtureAttachment(
    Session session,
    FixtureAttachment attachment, {
    AttachmentProgress? onProgress,
    HttpClient? transport,
    bool export = false,
  }) async {
    if (!attachment.isImage) throw const ImApiError('ATTACHMENT_NOT_READY');
    return base64Decode(
      'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAHCAIAAACgB3uHAAAAEUlEQVR4nGPYohsMRwxU5QAACBkhsdJO93sAAAAASUVORK5CYII=',
    );
  }
}

class _GroupReplyApi extends _CloudGroupCallApi {
  static const committedAt = '2026-11-30T08:00:00Z';

  @override
  Future<JsonObject> history(
    Session session,
    String conversation, {
    String? before,
    String? topicId,
    String? replyTo,
  }) async => {
    'items': [
      {
        'message_id': 'message_reply_target',
        'sender_user_id': 'usr_fixture_peer',
        'sender_username': 'Alice',
        'seq': '1',
        'committed_at': committedAt,
        'cloud_content': '确认会议安排',
      },
    ],
  };
}

class _GroupApi extends _PhoneApi {
  _GroupApi({bool realtime = false})
    : super(profile: 'development', realtime: realtime);

  String? groupName;
  String? invitedUser;
  final reports = <String?>[];

  @override
  Future<JsonObject> conversations(Session session, {String? page}) async => {
    'items': <JsonObject>[
      if (groupName != null)
        {
          'conversation_id': 'conv_grp',
          'group_id': 'grp_demo',
          'group_name': groupName,
          'type': 'GROUP',
        },
    ],
  };

  @override
  Future<JsonObject> createGroup(
    Session session,
    String name,
    String description, {
    String type = 'GROUP',
  }) async {
    groupName = name;
    return {'group_id': 'grp_demo'};
  }

  @override
  Future<JsonObject> groupDetail(Session session, String group) async => {
    'group_id': group,
    'name': groupName,
    'role': 'OWNER',
    'self_user_id': 'self_user',
    'crypto_state': 'REKEY_PENDING',
  };

  @override
  Future<JsonObject> groupMembers(Session session, String group) async => {
    'items': [
      {'user_id': 'self_user', 'role': 'OWNER'},
    ],
  };

  @override
  Future<JsonObject> contacts(Session session, {String? page}) async => {
    'items': [
      {'user_id': 'usr_friend', 'username': '邀请测试好友'},
    ],
  };

  @override
  Future<JsonObject> inviteGroupMember(
    Session session,
    String group,
    String user,
  ) async {
    invitedUser = user;
    return {'invite_id': 'inv_test'};
  }

  @override
  Future<JsonObject> report(
    Session session,
    String targetType,
    String targetId,
    String reason, {
    String? consentedEvidence,
  }) async {
    expect(targetType, 'GROUP');
    expect(targetId, 'grp_demo');
    reports.add(consentedEvidence);
    return {'report_id': 'rpt_id', 'status': 'PENDING'};
  }
}

class _GroupManagementApi extends _GroupApi {
  _GroupManagementApi({this.role = 'OWNER'}) {
    groupName = longGroupName;
  }

  static const longGroupName = '跨端体验设计与群组权限验收讨论小组';
  final String role;
  final JsonObject mediaSettings = {};
  @override
  Future<void> configureRoom(
    Session session,
    String group,
    JsonObject changes,
  ) async {
    mediaSettings.addAll(changes);
  }

  final inviteContactCursors = <String?>[];

  @override
  Future<JsonObject> groupDetail(Session session, String group) async => {
    ...await super.groupDetail(session, group),
    ...mediaSettings,
    'role': role,
    'member_count': role == 'OWNER' ? 2 : 4,
  };

  @override
  Future<JsonObject> groupMembers(Session session, String group) async => {
    'items': [
      {'user_id': 'self_user', 'username': 'CurrentUser', 'role': role},
      if (role != 'OWNER') ...[
        {'user_id': 'usr_owner', 'username': 'GroupOwner', 'role': 'OWNER'},
        {'user_id': 'usr_admin', 'username': 'OtherAdmin', 'role': 'ADMIN'},
      ],
      {'user_id': 'usr_member', 'username': 'GroupMember', 'role': 'MEMBER'},
    ],
  };

  @override
  Future<JsonObject> contacts(Session session, {String? page}) async {
    inviteContactCursors.add(page);
    return {
      'items': [
        if (page == null) {'user_id': 'usr_member', 'username': 'GroupMember'},
        {'user_id': 'usr_first', 'username': 'FirstContact'},
        if (page != null) {'user_id': 'usr_later', 'username': 'LaterContact'},
      ],
      if (page == null) 'next_page_token': 'invite_contacts_tail',
    };
  }
}

class _ChannelApi extends _GroupApi {
  _ChannelApi({this.paused = false});
  final bool paused;

  @override
  Future<JsonObject> conversations(Session session, {String? page}) async => {
    'items': [
      {
        'conversation_id': 'conv_grp',
        'group_id': 'grp_demo',
        'group_name': '发布频道',
        'type': 'CHANNEL',
        'encryption_mode': 'CLOUD',
        'role': paused ? 'OWNER' : 'MEMBER',
        'publishing_paused': paused,
        'can_send': false,
      },
    ],
  };

  @override
  Future<JsonObject> groupDetail(Session session, String group) async => {
    'group_id': group,
    'name': '发布频道',
    'type': 'CHANNEL',
    'encryption_mode': 'CLOUD',
    'role': paused ? 'OWNER' : 'MEMBER',
    'publishing_paused': paused,
    'members_can_send': true,
    'self_user_id': 'self_user',
    'member_count': 2,
    'crypto_state': 'CLOUD',
  };

  @override
  Future<JsonObject> groupMembers(Session session, String group) async => {
    'items': [],
  };
}

class _ModeratedRoomApi extends _GroupApi {
  _ModeratedRoomApi(this.type, {super.realtime});
  final String type;
  bool listedBan = false;
  bool denied = false;
  bool paused = false;
  int cachedHistoryReads = 0;
  int detailReads = 0;
  String get label => type == 'GROUP' ? '群组' : '频道';
  String get title => '测试$label';
  JsonObject get summary => {
    'group_id': 'grp_demo',
    'conversation_id': 'conv_grp',
    'group_name': title,
    'type': type,
    'encryption_mode': 'CLOUD',
    'role': 'OWNER',
    'banned': listedBan,
    'publishing_paused': paused,
    'can_send': !paused && !listedBan,
  };

  @override
  Future<JsonObject> conversations(Session session, {String? page}) async => {
    'items': [summary],
  };

  @override
  Future<JsonObject> groupDetail(Session session, String group) async {
    detailReads++;
    if (denied) throw const ImApiError('ROOM_BANNED', status: 403);
    return {...summary, 'name': title, 'member_count': 1};
  }

  @override
  Future<JsonObject?> cachedHistory(
    Session session,
    String conversation,
  ) async {
    cachedHistoryReads++;
    return null;
  }
}

class _OfflineRoomApi extends _PhoneApi {
  _OfflineRoomApi() : super(profile: 'development');
  final cacheReads = <String>[];
  final historyReads = <String>[];

  @override
  bool hasCachedSession(Session session) => true;

  @override
  Future<JsonObject?> cachedConversations(Session session) async => {
    'items': [
      for (final type in ['GROUP', 'CHANNEL'])
        {
          'group_id': type,
          'conversation_id': type,
          'group_name': type,
          'type': type,
          'encryption_mode': 'CLOUD',
          if (type == 'GROUP') 'banned': false,
        },
      {
        'group_id': 'banned',
        'conversation_id': 'banned',
        'group_name': '原已封禁',
        'type': 'GROUP',
        'encryption_mode': 'CLOUD',
        'banned': true,
      },
      {
        'conversation_id': 'direct',
        'peer_user_id': 'friend',
        'peer_username': '离线好友',
        'type': 'DIRECT',
        'encryption_mode': 'CLOUD',
      },
    ],
  };

  @override
  Future<JsonObject> conversations(Session session, {String? page}) async =>
      throw const ImApiError('NETWORK');

  @override
  Future<JsonObject> groupDetail(Session session, String group) async =>
      throw const ImApiError('NETWORK');

  @override
  Future<JsonObject?> cachedHistory(
    Session session,
    String conversation,
  ) async {
    cacheReads.add(conversation);
    return {
      'items': [
        {
          'message_id': 'cached',
          'seq': '1',
          'cloud_content': '本地消息 $conversation',
        },
      ],
    };
  }

  @override
  Future<JsonObject> history(
    Session session,
    String conversation, {
    String? before,
    String? topicId,
    String? replyTo,
  }) async {
    historyReads.add(conversation);
    throw const ImApiError('NETWORK');
  }
}

class _DiscussionBanApi extends _ModeratedRoomApi {
  _DiscussionBanApi() : super('CHANNEL');
  bool stale = true;
  bool offline = false;

  @override
  Future<JsonObject> discussionFor(Session session, String messageId) async {
    if (!stale) {
      if (offline) throw const ImApiError('NETWORK');
      throw const ImApiError('ROOM_BANNED', status: 403);
    }
    return {
      'group_id': 'linked',
      'conversation_id': 'linked_chat',
      'type': 'GROUP',
      'encryption_mode': 'CLOUD',
    };
  }

  @override
  Future<JsonObject> groupDetail(Session session, String group) async {
    if (group == 'linked') {
      if (offline) throw const ImApiError('NETWORK');
      throw const ImApiError('ROOM_BANNED', status: 403);
    }
    return {
      ...await super.groupDetail(session, group),
      'discussion_group_id': 'linked',
    };
  }
}

class _LiveRoomApi extends _ModeratedRoomApi {
  _LiveRoomApi() : super('GROUP', realtime: true);
  final changes = Completer<JsonObject>();

  @override
  Future<JsonObject> activeCall(
    Session session, {
    String? conversation,
  }) async => {'enabled': false, 'call': null};

  @override
  Future<JsonObject?> loadSyncCheckpoint(Session session) async => {
    'cursor': 'start',
  };

  @override
  Future<JsonObject> syncEvents(Session session, String cursor) =>
      changes.future;

  @override
  Future<void> saveSyncCheckpoint(
    Session session,
    String cursor,
    List<JsonObject> events,
    Set<String> deliveries,
  ) async {}
}

class _RecoveryApi extends _PhoneApi {
  _RecoveryApi() : super(profile: 'development');

  String? recoveryPhone;
  (String, String, String)? confirmation;

  @override
  Future<String> requestPasswordReset(String phone) async {
    recoveryPhone = phone;
    return 'reset-1';
  }

  @override
  Future<void> confirmPasswordReset(
    String id,
    String code,
    String password,
  ) async {
    confirmation = (id, code, password);
  }
}

class _DisabledAccountApi extends _PhoneApi {
  _DisabledAccountApi({this.pending = false})
    : super(includeHistory: true, realtime: pending);
  final bool pending;
  bool disabled = true;
  int logins = 0;
  int localExits = 0;
  late Session latest;

  @override
  Future<Session> login(String account, String password) async {
    if (disabled) throw const ImApiError('ACCOUNT_DISABLED', status: 403);
    return latest = Session(
      'access-${++logins}',
      'device',
      pending ? DeviceStatus.pending : DeviceStatus.active,
    );
  }

  @override
  Future<JsonObject> verification(Session session) async {
    if (disabled) {
      onAccountDisabled?.call(session);
      throw const ImApiError('ACCOUNT_DISABLED', status: 403);
    }
    return {'status': 'PENDING_VERIFICATION'};
  }

  @override
  Future<void> logout(Session session, {bool localOnly = false}) async {
    expect(localOnly, isTrue);
    localExits++;
    await super.logout(session, localOnly: localOnly);
    if (pending) throw const ImApiError('LOCAL_STATE_UNAVAILABLE');
  }
}

void main() {
  Future<_PhoneApi> openAuth(
    WidgetTester tester, {
    String? profile,
    bool includeHistory = false,
    _PhoneApi? source,
    AppearancePreferences? appearancePreferences,
  }) async {
    tester.view.physicalSize = const Size(390, 844);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final api =
        source ?? _PhoneApi(profile: profile, includeHistory: includeHistory);
    await tester.pumpWidget(
      BlackHoleApp(api: api, appearancePreferences: appearancePreferences),
    );
    await tester.pumpAndSettle();
    return api;
  }

  testWidgets(
    'disabled login and live disable return to the same login after confirmation',
    (tester) async {
      final api = _DisabledAccountApi();
      await openAuth(tester, source: api);
      Future<void> enterCredentials() async {
        await tester.enterText(
          find.widgetWithText(TextFormField, '手机号'),
          '12345678901',
        );
        await tester.enterText(
          find.widgetWithText(TextFormField, '密码'),
          'abcdef',
        );
        await tester.tap(find.widgetWithText(FilledButton, '登录'));
        await tester.pumpAndSettle();
      }

      await enterCredentials();
      expect(
        find.text(const ImApiError('ACCOUNT_DISABLED').message),
        findsOneWidget,
      );
      expect(find.byType(AlertDialog), findsNothing);
      api.disabled = false;
      await enterCredentials();
      final old = api.latest;
      await tester.tap(find.text('测试好友'));
      await tester.pumpAndSettle();
      expect(find.text('消息 100'), findsOneWidget);
      api.onAccountDisabled!(old);
      api.onAccountDisabled!(old);
      await tester.pumpAndSettle();
      expect(api.localExits, 1);
      expect(find.text('账号已停用'), findsOneWidget);
      expect(find.widgetWithText(FilledButton, '登录'), findsNothing);
      await tester.tapAt(const Offset(5, 5));
      await tester.binding.handlePopRoute();
      await tester.pumpAndSettle();
      expect(find.text('账号已停用'), findsOneWidget);
      await tester.tap(find.widgetWithText(FilledButton, '确定'));
      await tester.pumpAndSettle();
      expect(find.widgetWithText(FilledButton, '登录'), findsOneWidget);
      expect(find.text('消息 100'), findsNothing);
      await enterCredentials();
      api.onAccountDisabled!(old);
      await tester.pumpAndSettle();
      expect(api.localExits, 1);
      expect(find.text('测试好友'), findsOneWidget);
    },
  );

  testWidgets(
    'a pending device detects a disabled account while waiting for approval',
    (tester) async {
      final api = _DisabledAccountApi(pending: true)..disabled = false;
      await openAuth(tester, source: api);
      await tester.enterText(
        find.widgetWithText(TextFormField, '手机号'),
        '12345678901',
      );
      await tester.enterText(
        find.widgetWithText(TextFormField, '密码'),
        'abcdef',
      );
      await tester.tap(find.widgetWithText(FilledButton, '登录'));
      await tester.pumpAndSettle();
      expect(find.text('刷新验证状态'), findsOneWidget);
      api.disabled = true;
      await tester.pump(const Duration(seconds: 5));
      await tester.pumpAndSettle();
      expect(find.text('账号已停用'), findsOneWidget);
      await tester.tap(find.widgetWithText(FilledButton, '确定'));
      await tester.pumpAndSettle();
      expect(api.localExits, 1);
      expect(find.widgetWithText(FilledButton, '登录'), findsOneWidget);
    },
  );

  Future<void> openContacts(WidgetTester tester, _ContactSearchApi api) async {
    await openAuth(tester, source: api);
    await tester.enterText(
      find.widgetWithText(TextFormField, '手机号'),
      '12345678901',
    );
    await tester.enterText(find.widgetWithText(TextFormField, '密码'), 'abcdef');
    await tester.tap(find.widgetWithText(FilledButton, '登录'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('联系人'));
    await tester.pumpAndSettle();
  }

  Future<void> openGroupDetails(
    WidgetTester tester,
    _GroupManagementApi api, {
    bool narrowDark = false,
  }) async {
    await openAuth(tester, source: api);
    await tester.enterText(
      find.widgetWithText(TextFormField, '手机号'),
      '12345678901',
    );
    await tester.enterText(find.widgetWithText(TextFormField, '密码'), 'abcdef');
    await tester.tap(find.widgetWithText(FilledButton, '登录'));
    await tester.pumpAndSettle();
    if (narrowDark) {
      tester.view.physicalSize = const Size(320, 760);
      final dispatcher = tester.platformDispatcher;
      dispatcher.platformBrightnessTestValue = Brightness.dark;
      dispatcher.textScaleFactorTestValue = 1.6;
      addTearDown(dispatcher.clearPlatformBrightnessTestValue);
      addTearDown(dispatcher.clearTextScaleFactorTestValue);
      await tester.pumpAndSettle();
    }
    await tester.tap(find.text(_GroupManagementApi.longGroupName));
    await tester.pumpAndSettle();
  }

  Future<void> selectPrefix(WidgetTester tester, String prefix) async {
    await tester.tap(find.byType(DropdownButton<String>));
    await tester.pumpAndSettle();
    await tester.tap(find.text(prefix).last);
    await tester.pumpAndSettle();
  }

  testWidgets(
    'video incoming call can answer as audio and return after minimizing',
    (tester) async {
      final api = _IncomingCallApi();
      await openAuth(tester, source: api);
      await tester.enterText(
        find.widgetWithText(TextFormField, '手机号'),
        '12345678901',
      );
      await tester.enterText(
        find.widgetWithText(TextFormField, '密码'),
        'abcdef',
      );
      await tester.tap(find.widgetWithText(FilledButton, '登录'));
      await tester.pumpAndSettle();
      expect(find.text('视频接听'), findsOneWidget);
      await tester.tap(find.text('仅语音接听'));
      await tester.pumpAndSettle();
      expect(api.actions, ['ACCEPT']);
      await tester.tap(find.byTooltip('收起通话'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('返回通话'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('挂断'));
      await tester.pumpAndSettle();
      expect(api.actions, ['ACCEPT', 'END']);
      expect(find.text('返回通话'), findsNothing);
      await tester.pumpWidget(const SizedBox.shrink());
      await tester.pump();
    },
  );

  testWidgets('cloud chats expose calls and groups complete typed mentions', (
    tester,
  ) async {
    await openAuth(tester, source: _CloudGroupCallApi());
    await tester.enterText(
      find.widgetWithText(TextFormField, '手机号'),
      '12345678901',
    );
    await tester.enterText(find.widgetWithText(TextFormField, '密码'), 'abcdef');
    await tester.tap(find.widgetWithText(FilledButton, '登录'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('联调联系人'));
    await tester.pumpAndSettle();
    expect(find.byTooltip('录制语音'), findsOneWidget);
    await tester.tap(find.byTooltip('音视频通话'));
    await tester.pumpAndSettle();
    expect(find.text('语音通话'), findsOneWidget);
    expect(find.text('视频通话'), findsOneWidget);
    await tester.binding.handlePopRoute();
    await tester.pumpAndSettle();
    await tester.binding.handlePopRoute();
    await tester.pumpAndSettle();
    await tester.tap(find.text('联调群'));
    await tester.pumpAndSettle();
    await tester.tap(find.byTooltip('音视频通话'));
    await tester.pumpAndSettle();
    expect(find.text('语音通话'), findsOneWidget);
    expect(find.text('视频通话'), findsOneWidget);
    await tester.binding.handlePopRoute();
    await tester.pumpAndSettle();
    final composer = find.widgetWithText(TextField, '输入消息');
    expect(find.byTooltip('提及成员'), findsNothing);
    await tester.enterText(composer, '前文 @');
    await tester.pumpAndSettle();
    expect(find.text('@Alice'), findsOneWidget);
    expect(find.text('@Bob'), findsOneWidget);
    tester.testTextInput.updateEditingValue(
      const TextEditingValue(
        text: '前文 @al 后文',
        selection: TextSelection.collapsed(offset: 6),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.text('@Bob'), findsNothing);
    await tester.tap(find.text('@Alice'));
    await tester.pumpAndSettle();
    expect(tester.widget<TextField>(composer).controller!.text, '前文 @Alice 后文');
    expect(find.text('@Alice'), findsNothing);
    await tester.enterText(composer, 'email@example');
    await tester.pumpAndSettle();
    expect(find.text('没有匹配的成员'), findsNothing);
    await tester.pumpWidget(const SizedBox.shrink());
    await tester.pump();
  });

  testWidgets('contact search ignores stale responses and clears old actions', (
    tester,
  ) async {
    final api = _ContactSearchApi();
    await openContacts(tester, api);
    final field = find.widgetWithText(TextField, '搜索用户名或用户 ID');

    Future<void> search(String query) async {
      await tester.enterText(field, query);
      await tester.testTextInput.receiveAction(TextInputAction.search);
      await tester.pump();
    }

    await search('first');
    api.completeSearch('first');
    await tester.pumpAndSettle();
    expect(find.text('搜索结果 first'), findsOneWidget);

    await search('older');
    expect(find.text('搜索结果 first'), findsNothing);
    await search('newest');
    api.completeSearch('newest');
    await tester.pumpAndSettle();
    api.completeSearch('older');
    await tester.pumpAndSettle();
    expect(find.text('搜索结果 newest'), findsOneWidget);
    expect(find.text('搜索结果 older'), findsNothing);
  });

  testWidgets('incoming requests append and accept runs only once', (
    tester,
  ) async {
    final api = _ContactSearchApi();
    await openContacts(tester, api);
    await tester.tap(find.text('好友申请'));
    await tester.pumpAndSettle();
    expect(find.text('Alice'), findsOneWidget);
    await tester.tap(find.text('加载更多'));
    await tester.pumpAndSettle();
    expect(find.text('Alice'), findsOneWidget);
    expect(find.text('Bob'), findsOneWidget);

    final acceptBob = find.text('接受').last;
    await tester.tap(acceptBob);
    await tester.tap(acceptBob);
    expect(api.accepted, ['second_request']);
    api.acceptPending.complete();
    await tester.pumpAndSettle();
    expect(find.text('Bob'), findsNothing);
  });

  testWidgets('contact pagination deduplicates rows and survives chat return', (
    tester,
  ) async {
    final api = _ContactSearchApi();
    await openContacts(tester, api);
    await tester.tap(find.text('加载更多'));
    await tester.pumpAndSettle();
    expect(api.contactPages, [null, 'page_2']);
    expect(find.text('已有联系人甲'), findsOneWidget);
    await tester.tap(find.text('分页联系人乙'));
    await tester.pumpAndSettle();
    expect(api.openedChats, ['user_contact2']);
    expect(find.byTooltip('用户资料'), findsOneWidget);
    await tester.binding.handlePopRoute();
    await tester.pumpAndSettle();
    expect(api.contactPages, [null, 'page_2']);
    expect(find.text('分页联系人乙'), findsOneWidget);
  });

  testWidgets('settings shows the saved profile on return', (tester) async {
    await openAuth(tester, source: _OwnProfileApi());
    await tester.enterText(
      find.widgetWithText(TextFormField, '手机号'),
      '12345678901',
    );
    await tester.enterText(find.widgetWithText(TextFormField, '密码'), 'abcdef');
    await tester.tap(find.widgetWithText(FilledButton, '登录'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('设置'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('初始名称'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('编辑资料'));
    await tester.pumpAndSettle();
    await tester.enterText(
      find.widgetWithText(TextFormField, '显示名称'),
      '更新后的名称',
    );
    await tester.ensureVisible(find.text('保存资料'));
    await tester.tap(find.text('保存资料'));
    await tester.pumpAndSettle();
    expect(find.text('资料已保存。'), findsOneWidget);
    await tester.binding.handlePopRoute();
    await tester.pumpAndSettle();
    expect(find.text('更新后的名称'), findsOneWidget);
    expect(find.text('初始名称'), findsNothing);
  });

  testWidgets('visible message actions quote a dated group message', (
    tester,
  ) async {
    await openAuth(tester, source: _GroupReplyApi());
    await tester.enterText(
      find.widgetWithText(TextFormField, '手机号'),
      '12345678901',
    );
    await tester.enterText(find.widgetWithText(TextFormField, '密码'), 'abcdef');
    await tester.tap(find.widgetWithText(FilledButton, '登录'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('联调群'));
    await tester.pumpAndSettle();

    final original = find.text('确认会议安排');
    final date = DateTime.parse(_GroupReplyApi.committedAt).toLocal();
    final localizedDate = MaterialLocalizations.of(tester.element(original))
        .formatFullDate(date);
    expect(find.text(localizedDate), findsOneWidget);
    final composer = find.widgetWithText(TextField, '输入消息');
    await tester.enterText(composer, '已有草稿');
    await tester.tap(find.byTooltip('消息操作'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('回复'));
    await tester.pumpAndSettle();
    expect(original, findsNWidgets(2));
    await tester.tap(find.byTooltip('取消回复'));
    await tester.pumpAndSettle();
    expect(original, findsOneWidget);
    expect(tester.widget<TextField>(composer).controller!.text, '已有草稿');
  });

  testWidgets(
    'call menu explains disabled service while voice recording remains available',
    (tester) async {
      await openAuth(tester, source: _CloudGroupCallApi(callsEnabled: false));
      await tester.enterText(
        find.widgetWithText(TextFormField, '手机号'),
        '12345678901',
      );
      await tester.enterText(
        find.widgetWithText(TextFormField, '密码'),
        'abcdef',
      );
      await tester.tap(find.widgetWithText(FilledButton, '登录'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('联调联系人'));
      await tester.pumpAndSettle();
      expect(find.byTooltip('录制语音'), findsOneWidget);
      await tester.tap(find.byTooltip('音视频通话'));
      await tester.pumpAndSettle();
      expect(find.text('通话服务尚未启用，请检查 LiveKit 配置。'), findsOneWidget);
      for (final label in ['语音通话', '视频通话']) {
        final item = find.ancestor(
          of: find.text(label),
          matching: find.byType(PopupMenuItem<bool>),
        );
        expect(tester.widget<PopupMenuItem<bool>>(item).enabled, isFalse);
      }
      await tester.pumpWidget(const SizedBox.shrink());
      await tester.pump();
    },
  );

  testWidgets('invited registration submits the server invite with the phone', (
    tester,
  ) async {
    final api = await openAuth(
      tester,
      source: _PhoneApi()..inviteRequired = true,
    );
    await tester.tap(find.text('没有账号？手机号注册'));
    await tester.pumpAndSettle();
    await tester.enterText(
      find.widgetWithText(TextFormField, '手机号'),
      '12345678901',
    );
    await tester.enterText(
      find.widgetWithText(TextFormField, '服务器邀请码'),
      'test-invite',
    );
    await tester.tap(find.text('发送验证码'));
    await tester.pumpAndSettle();
    expect(api.submittedInvite, 'test-invite');
    await tester.pump(const Duration(seconds: 60));
  });

  testWidgets('registration binds verification to the selected full number', (
    tester,
  ) async {
    final api = await openAuth(tester);
    await tester.tap(find.text('没有账号？手机号注册'));
    await tester.pumpAndSettle();
    await tester.enterText(
      find.widgetWithText(TextFormField, '手机号'),
      '12345678901',
    );
    await tester.tap(find.text('发送验证码'));
    await tester.pumpAndSettle();
    expect(api.phone, '+8612345678901');
    expect(find.text('验证码请求已受理，请查看短信。'), findsOneWidget);
    expect(find.text('60s 后重发'), findsOneWidget);
    expect(
      tester
          .widget<OutlinedButton>(
            find.widgetWithText(OutlinedButton, '60s 后重发'),
          )
          .onPressed,
      isNull,
    );
    await tester.pump(const Duration(seconds: 60));
    expect(find.text('重发验证码'), findsOneWidget);

    await selectPrefix(tester, '+1');
    await tester.enterText(
      find.widgetWithText(TextFormField, '短信验证码'),
      '012345',
    );
    await tester.enterText(find.widgetWithText(TextFormField, '用户名'), 'Alice');
    await tester.enterText(find.widgetWithText(TextFormField, '密码'), 'abcdef');
    final confirmation = find.widgetWithText(TextFormField, '确认密码');
    final create = find.text('创建账号');
    await tester.enterText(confirmation, 'abcdeg');
    await tester.ensureVisible(create);
    await tester.tap(create);
    await tester.pumpAndSettle();
    expect(find.text('两次输入的密码不一致'), findsOneWidget);
    expect(api.registeredWith, isNull);
    await tester.enterText(confirmation, 'abcdef');
    await tester.ensureVisible(create);
    await tester.tap(create);
    await tester.pumpAndSettle();
    expect(api.registeredWith, isNull);
    expect(find.text('请向当前手机号发送验证码。'), findsOneWidget);

    await tester.tap(find.text('发送验证码'));
    await tester.pumpAndSettle();
    expect(api.phone, '+112345678901');
    await tester.enterText(
      find.widgetWithText(TextFormField, '短信验证码'),
      '012345',
    );
    await tester.tap(find.text('创建账号'));
    await tester.pumpAndSettle();
    expect(api.registeredWith, 'test_sms_id');
    final loginPhone = find.descendant(
      of: find.widgetWithText(TextFormField, '手机号'),
      matching: find.byType(EditableText),
    );
    expect(
      tester.widget<EditableText>(loginPhone).controller.text,
      '12345678901',
    );
    expect(find.text('+1'), findsOneWidget);
    expect(find.widgetWithText(TextFormField, '用户名'), findsNothing);
  });

  testWidgets('SMS rate-limit countdown follows Retry-After', (tester) async {
    final api = await openAuth(tester);
    api.retryAfter = 2;
    await tester.tap(find.text('没有账号？手机号注册'));
    await tester.pumpAndSettle();
    await tester.enterText(
      find.widgetWithText(TextFormField, '手机号'),
      '12345678901',
    );
    await tester.tap(find.text('发送验证码'));
    await tester.pumpAndSettle();
    expect(
      tester
          .widget<OutlinedButton>(find.widgetWithText(OutlinedButton, '2s 后重发'))
          .onPressed,
      isNull,
    );
    await tester.pump(const Duration(seconds: 2));
    expect(
      tester
          .widget<OutlinedButton>(find.widgetWithText(OutlinedButton, '发送验证码'))
          .onPressed,
      isNotNull,
    );
  });

  for (final profile in ['development', 'strict']) {
    testWidgets('device activation follows the $profile fixture profile', (
      tester,
    ) async {
      final api = await openAuth(tester, profile: profile);
      await tester.enterText(
        find.widgetWithText(TextFormField, '手机号'),
        '12345678901',
      );
      await tester.enterText(
        find.widgetWithText(TextFormField, '密码'),
        'abcdef',
      );
      await tester.tap(find.widgetWithText(FilledButton, '登录'));
      await tester.pumpAndSettle();
      expect(api.activations, profile == 'development' ? 1 : 0);
      expect(
        find.text('联调验证此设备'),
        profile == 'development' ? findsNothing : findsOneWidget,
      );
    });
  }

  testWidgets('login only accepts a phone number', (tester) async {
    final api = await openAuth(tester);
    expect(find.text('用户名登录'), findsNothing);
    await selectPrefix(tester, '+1');
    await tester.enterText(
      find.widgetWithText(TextFormField, '手机号'),
      '5551234567',
    );
    final password = find.widgetWithText(TextFormField, '密码');
    await tester.enterText(password, 'abcde');
    final editable = find.descendant(
      of: password,
      matching: find.byType(EditableText),
    );
    expect(tester.widget<EditableText>(editable).obscureText, isTrue);
    await tester.tap(find.byTooltip('显示密码'));
    await tester.pumpAndSettle();
    expect(tester.widget<EditableText>(editable).obscureText, isFalse);
    expect(tester.widget<EditableText>(editable).controller.text, 'abcde');
    await tester.tap(find.byTooltip('隐藏密码'));
    await tester.pumpAndSettle();
    expect(tester.widget<EditableText>(editable).obscureText, isTrue);
    final submit = find.widgetWithText(FilledButton, '登录');
    await tester.tap(submit);
    await tester.pumpAndSettle();
    expect(api.loginAccount, isNull);
    expect(find.text('至少输入 6 个字符'), findsOneWidget);

    await tester.enterText(password, 'abcdef');
    await tester.tap(submit);
    await tester.pumpAndSettle();
    expect(api.loginAccount, '+15551234567');

    await tester.enterText(find.widgetWithText(TextFormField, '手机号'), 'Alice');
    await tester.tap(submit);
    await tester.pumpAndSettle();
    expect(find.text('请输入有效的手机号'), findsOneWidget);
    expect(api.loginAccount, '+15551234567');
  });

  testWidgets(
    'forgot password uses a phone and waits for matching confirmation',
    (tester) async {
      final api = _RecoveryApi();
      await openAuth(tester, source: api);
      await tester.enterText(
        find.widgetWithText(TextFormField, '手机号'),
        '12345678901',
      );
      await tester.tap(find.text('忘记密码'));
      await tester.pumpAndSettle();
      expect(find.text('+8612345678901'), findsOneWidget);
      await tester.tap(find.text('申请验证码'));
      await tester.pumpAndSettle();
      expect(api.recoveryPhone, '+8612345678901');
      await tester.enterText(find.widgetWithText(TextField, '邮件验证码'), '123456');
      await tester.enterText(
        find.widgetWithText(TextField, '新密码'),
        'secret-data',
      );
      await tester.enterText(
        find.widgetWithText(TextField, '确认新密码'),
        'different',
      );
      await tester.tap(find.text('确认'));
      await tester.pumpAndSettle();
      expect(api.confirmation, isNull);
      await tester.enterText(
        find.widgetWithText(TextField, '确认新密码'),
        'secret-data',
      );
      await tester.tap(find.text('确认'));
      await tester.pumpAndSettle();
      expect(api.confirmation, ('reset-1', '123456', 'secret-data'));
    },
  );

  testWidgets(
    'chat starts at the latest page and keeps its position on older paging',
    (tester) async {
      final api = await openAuth(
        tester,
        profile: 'development',
        includeHistory: true,
      );
      await tester.enterText(
        find.widgetWithText(TextFormField, '手机号'),
        '12345678901',
      );
      await tester.enterText(
        find.widgetWithText(TextFormField, '密码'),
        'abcdef',
      );
      await tester.tap(find.widgetWithText(FilledButton, '登录'));
      await tester.pumpAndSettle();
      expect(find.text('fixture_chat'), findsNothing);
      await tester.tap(find.widgetWithText(Tab, '群聊'));
      await tester.pumpAndSettle();
      expect(find.text('当前列表没有匹配的会话'), findsOneWidget);
      await tester.tap(find.widgetWithText(Tab, '未读'));
      await tester.pumpAndSettle();
      final search = find.widgetWithText(TextField, '搜索会话名称');
      await tester.enterText(search, '无匹配');
      await tester.pumpAndSettle();
      expect(find.text('当前列表没有匹配的会话'), findsOneWidget);
      await tester.enterText(search, '测试');
      await tester.pumpAndSettle();
      await tester.tap(find.text('测试好友'));
      await tester.pumpAndSettle();
      expect(api.historyCursors, [null]);
      expect(find.text('云聊天'), findsOneWidget);
      expect(find.text('消息 100'), findsOneWidget);
      final latest = find.byKey(const ValueKey('message_100'));
      expect(
        find.descendant(of: latest, matching: find.text('测试好友')),
        findsOneWidget,
      );
      expect(find.text('usr_fixture_peer'), findsNothing);
      expect(find.text('消息 51'), findsNothing);
      expect(find.text('消息 50'), findsNothing);
      await tester.tap(find.byTooltip('用户资料'));
      await tester.pumpAndSettle();
      expect(find.text('明早确认设计稿。'), findsOneWidget);
      await tester.binding.handlePopRoute();
      await tester.pumpAndSettle();
      await tester.longPress(find.text('消息 100'));
      await tester.pumpAndSettle();
      expect(find.text('为自己删除'), findsOneWidget);
      await tester.tapAt(const Offset(5, 100));
      await tester.pumpAndSettle();
      final list = find.byType(CustomScrollView);
      final position = tester
          .state<ScrollableState>(
            find.descendant(of: list, matching: find.byType(Scrollable)),
          )
          .position;
      for (var step = 0; step < 12 && api.historyCursors.length == 1; step++) {
        await tester.drag(list, const Offset(0, 400));
        await tester.pump(const Duration(milliseconds: 250));
      }
      expect(api.historyCursors, [null, '51']);
      await tester.pump(const Duration(seconds: 1));
      await tester.pump();
      final oldest = find.text('消息 51');
      final pinned = tester.getTopLeft(oldest).dy;
      api.olderPage.complete();
      await tester.pumpAndSettle();
      expect(api.historyCursors, [null, '51']);
      expect(tester.getTopLeft(oldest).dy, closeTo(pinned, 1));
      expect(position.maxScrollExtent, greaterThan(position.pixels + 500));
      await tester.tap(find.byTooltip('回到最新消息'));
      await tester.pumpAndSettle();
      expect(position.pixels, 0);
      await tester.tap(find.byType(BackButton));
      await tester.pumpAndSettle();
      expect(find.text('测试好友'), findsOneWidget);
      expect(tester.widget<TextField>(search).controller!.text, '测试');
      final unread = tester.element(find.widgetWithText(Tab, '未读'));
      expect(DefaultTabController.of(unread).index, 1);
      await tester.tap(find.text('设置'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('登录设备'));
      await tester.pumpAndSettle();
      expect(find.text('联调设备'), findsOneWidget);
      await tester.binding.handlePopRoute();
      await tester.pumpAndSettle();
      expect(find.text('联调设备'), findsNothing);
      expect(find.text('登录设备'), findsOneWidget);
    },
  );

  testWidgets('appearance choices follow the system and survive a restart', (
    tester,
  ) async {
    final preferences = _MemoryAppearancePreferences();
    final dispatcher = tester.platformDispatcher;
    dispatcher.platformBrightnessTestValue = Brightness.light;
    addTearDown(dispatcher.clearPlatformBrightnessTestValue);
    await openAuth(
      tester,
      profile: 'development',
      appearancePreferences: preferences,
    );
    await tester.enterText(
      find.widgetWithText(TextFormField, '手机号'),
      '12345678901',
    );
    await tester.enterText(find.widgetWithText(TextFormField, '密码'), 'abcdef');
    await tester.tap(find.widgetWithText(FilledButton, '登录'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('设置'));
    await tester.pumpAndSettle();

    final settings = find.text('主题');
    Brightness brightness() => Theme.of(tester.element(settings)).brightness;

    Future<void> selectTheme(String label) async {
      await tester.ensureVisible(settings);
      await tester.tap(settings);
      await tester.pumpAndSettle();
      await tester.tap(find.text(label).last);
      await tester.pumpAndSettle();
    }

    expect(brightness(), Brightness.light);
    expect(find.text('事件视界'), findsOneWidget);
    await tester.tap(find.text('皮肤'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('轨道星图'));
    await tester.pumpAndSettle();
    expect(preferences.skin, AppSkin.orbit);
    await selectTheme('深色');
    expect(brightness(), Brightness.dark);
    preferences.initialLoad.complete(ThemeMode.light);
    await tester.pumpAndSettle();
    expect(brightness(), Brightness.dark);
    await selectTheme('跟随系统');
    expect(brightness(), Brightness.light);
    dispatcher.platformBrightnessTestValue = Brightness.dark;
    await tester.pumpAndSettle();
    expect(brightness(), Brightness.dark);
    await selectTheme('浅色');
    expect(brightness(), Brightness.light);
    expect(preferences.savedModes, [
      ThemeMode.dark,
      ThemeMode.system,
      ThemeMode.light,
    ]);

    await tester.pumpWidget(const SizedBox.shrink());
    await tester.pumpWidget(
      BlackHoleApp(
        api: _PhoneApi(profile: 'development'),
        appearancePreferences: preferences,
      ),
    );
    await tester.pumpAndSettle();
    final login = find.widgetWithText(FilledButton, '登录');
    expect(Theme.of(tester.element(login)).brightness, Brightness.light);
    expect(
      Theme.of(tester.element(login)).colorScheme.primary,
      const Color(0xffa82d60),
    );
    expect(
      tester.widget<MaterialApp>(find.byType(MaterialApp)).themeMode,
      ThemeMode.light,
    );
  });

  testWidgets('system appearance changes keep the active chat at phone width', (
    tester,
  ) async {
    final dispatcher = tester.platformDispatcher;
    dispatcher.platformBrightnessTestValue = Brightness.light;
    addTearDown(dispatcher.clearPlatformBrightnessTestValue);
    addTearDown(dispatcher.clearTextScaleFactorTestValue);
    final api = await openAuth(
      tester,
      profile: 'development',
      includeHistory: true,
    );
    tester.view.physicalSize = const Size(320, 760);
    dispatcher.textScaleFactorTestValue = 1.3;
    await tester.enterText(
      find.widgetWithText(TextFormField, '手机号'),
      '12345678901',
    );
    await tester.enterText(find.widgetWithText(TextFormField, '密码'), 'abcdef');
    await tester.tap(find.widgetWithText(FilledButton, '登录'));
    await tester.pumpAndSettle();
    final peer = find.text('测试好友');
    expect(Theme.of(tester.element(peer)).brightness, Brightness.light);
    await tester.tap(peer);
    await tester.pumpAndSettle();
    final latest = find.text('消息 100');
    final composer = find.widgetWithText(TextField, '输入消息');
    Finder wallpaper(String mode) => find.byWidgetPredicate(
      (widget) =>
          widget is DecoratedBox &&
          widget.decoration is BoxDecoration &&
          (widget.decoration as BoxDecoration).image?.image ==
              AssetImage('assets/wallpapers/horizon-$mode.webp'),
    );
    expect(wallpaper('light'), findsOneWidget);
    await tester.enterText(composer, '待发送的草稿');

    dispatcher.platformBrightnessTestValue = Brightness.dark;
    await tester.pumpAndSettle();
    expect(Theme.of(tester.element(latest)).brightness, Brightness.dark);
    expect(wallpaper('dark'), findsOneWidget);
    expect(tester.widget<TextField>(composer).controller!.text, '待发送的草稿');
    tester.view.viewInsets = const FakeViewPadding(bottom: 250);
    addTearDown(tester.view.resetViewInsets);
    await tester.pumpAndSettle();
    expect(tester.getBottomRight(composer).dy, lessThanOrEqualTo(510));
    expect(latest, findsOneWidget);
    expect(api.historyCursors, [null]);
    await tester.binding.handlePopRoute();
    await tester.pumpAndSettle();
    expect(Theme.of(tester.element(peer)).brightness, Brightness.dark);
    expect(tester.takeException(), isNull);
  });

  testWidgets(
    'media actions intersect source and inherited permissions and forward to the selected person',
    (tester) async {
      final api = _SharePolicyApi();
      await openAuth(tester, source: api);
      await tester.enterText(
        find.widgetWithText(TextFormField, '手机号'),
        '12345678901',
      );
      await tester.enterText(
        find.widgetWithText(TextFormField, '密码'),
        'abcdef',
      );
      await tester.tap(find.widgetWithText(FilledButton, '登录'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('联调群'));
      await tester.pumpAndSettle();
      await tester.tap(find.byTooltip('消息操作'));
      await tester.pumpAndSettle();
      expect(find.text('下载媒体'), findsNothing);
      expect(find.text('分享至群组'), findsNothing);
      expect(find.text('分享至频道'), findsNothing);
      await tester.tap(find.text('分享至个人'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('联调联系人'));
      await tester.pumpAndSettle();
      expect(api.forwarded, {
        'source': 'album',
        'target': 'conv_direct_cloud',
        'mode': 'CLOUD',
        'source_ids': ['video'],
      });
    },
  );

  testWidgets(
    'gallery opens on the tapped cell and swipes across eligible messages with their own permissions',
    (tester) async {
      final api = _GalleryHistoryApi();
      await openAuth(tester, source: api);
      await tester.enterText(
        find.widgetWithText(TextFormField, '手机号'),
        '12345678901',
      );
      await tester.enterText(
        find.widgetWithText(TextFormField, '密码'),
        'abcdef',
      );
      await tester.tap(find.widgetWithText(FilledButton, '登录'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('联调群'));
      await tester.pumpAndSettle();
      await tester.tap(find.bySemanticsLabel('查看图片 1/2，last.jpg'));
      await waitForViewerPhoto(tester, 'last.jpg');
      final pages = find.byType(PageView).last;
      expect(find.text('2 / 3'), findsOneWidget);
      expect(find.text('last.jpg'), findsOneWidget);
      expect(find.byTooltip('保存媒体'), findsNothing);
      await tester.drag(pages, const Offset(240, 0));
      await waitForViewerPhoto(tester, 'first.jpg');
      expect(find.text('1 / 3'), findsOneWidget);
      expect(find.text('first.jpg'), findsOneWidget);
      expect(find.byTooltip('保存媒体'), findsOneWidget);
      await tester.drag(pages, const Offset(-240, 0));
      await waitForViewerPhoto(tester, 'last.jpg');
      expect(find.text('2 / 3'), findsOneWidget);
      expect(api.previewChecks, contains('last.jpg'));
      await tester.drag(pages, const Offset(-240, 0));
      await tester.pumpAndSettle();
      expect(find.text('3 / 3'), findsOneWidget);
      expect(find.text('clip.mp4'), findsOneWidget);
      expect(find.text('加载失败'), findsOneWidget);
      await tester.drag(pages, const Offset(240, 0));
      await tester.pumpAndSettle();
      expect(find.text('3 / 3'), findsOneWidget);
      expect(find.text('重试'), findsOneWidget);
      await tester.tap(find.byTooltip('关闭媒体查看器'));
      await tester.pumpAndSettle();
      expect(find.text('相册'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
      await tester.pumpAndSettle();
    },
  );

  testWidgets('channel subscriber reads history without a composer', (
    tester,
  ) async {
    await openAuth(tester, source: _ChannelApi());
    await tester.enterText(
      find.widgetWithText(TextFormField, '手机号'),
      '12345678901',
    );
    await tester.enterText(find.widgetWithText(TextFormField, '密码'), 'abcdef');
    await tester.tap(find.widgetWithText(FilledButton, '登录'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('发布频道'));
    await tester.pumpAndSettle();
    expect(find.text('消息 100'), findsOneWidget);
    expect(find.byTooltip('频道资料'), findsOneWidget);
    expect(find.widgetWithText(TextField, '输入消息'), findsNothing);
    await tester.tap(find.byTooltip('频道资料'));
    await tester.pumpAndSettle();
    expect(find.text('频道 · 2 位订阅者'), findsOneWidget);
    expect(find.text('生成邀请链接'), findsNothing);
    await tester.binding.handlePopRoute();
    await tester.pumpAndSettle();
    expect(find.text('消息 100'), findsOneWidget);
    expect(find.widgetWithText(TextField, '输入消息'), findsNothing);
  });

  testWidgets(
    'mixed media can be removed, reordered and sent with its caption in one retryable request',
    (tester) async {
      final api = _AlbumApi();
      final previous = fp.FilePickerPlatform.instance;
      final picker = _AlbumPicker();
      fp.FilePickerPlatform.instance = picker;
      addTearDown(() => fp.FilePickerPlatform.instance = previous);
      await openAuth(tester, source: api);
      await tester.enterText(
        find.widgetWithText(TextFormField, '手机号'),
        '12345678901',
      );
      await tester.enterText(
        find.widgetWithText(TextFormField, '密码'),
        'abcdef',
      );
      await tester.tap(find.widgetWithText(FilledButton, '登录'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('测试好友').first);
      await tester.pumpAndSettle();
      Future<void> pick(List<String> names) async {
        picker.names = names;
        await tester.tap(find.byTooltip('添加媒体或文件'));
        await tester.pumpAndSettle();
        await tester.tap(find.text('图片和视频'));
        await tester.pumpAndSettle();
      }

      await pick(List.generate(10, (i) => 'p$i.jpg'));
      expect(find.text('每条消息最多可添加 9 张图片或视频。'), findsOneWidget);
      await tester.pump(const Duration(seconds: 5));
      await tester.pumpAndSettle();
      await pick(['first.jpg', 'clip.mp4', 'remove.png']);
      expect(api.uploads, isEmpty);
      await tester.tap(find.byTooltip('编辑第 3 项，remove.png'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('移除'));
      await tester.pumpAndSettle();
      await tester.tap(find.byTooltip('编辑第 2 项，clip.mp4'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('向前移动'));
      await tester.pumpAndSettle();
      await tester.enterText(find.widgetWithText(TextField, '添加媒体说明'), '说明');
      await tester.tap(find.widgetWithText(FilledButton, '发送'));
      await tester.pumpAndSettle();
      expect(api.uploads, ['clip.mp4', 'first.jpg']);
      expect(api.drafts, hasLength(1));
      await tester.pump(const Duration(seconds: 5));
      await tester.pumpAndSettle();
      await tester.tap(find.widgetWithText(FilledButton, '重试'));
      await tester.pumpAndSettle();
      expect(api.drafts[0], same(api.drafts[1]));
      expect(api.uploads, hasLength(2));
      final album = MediaAlbum.parse(
        api.fixtureDraftText(api.drafts.first),
        api.drafts.first['attachment_ids'],
      )!;
      expect(album.items.map((i) => i.name), ['clip.mp4', 'first.jpg']);
      expect(album.caption, '说明');
      expect(find.widgetWithText(TextField, '输入消息'), findsOneWidget);
    },
  );

  for (final kind in ['GROUP', 'CHANNEL']) {
    testWidgets(
      '$kind blocks listed and stale bans before history, then reopens',
      (tester) async {
        final api = _ModeratedRoomApi(kind)..listedBan = true;
        await openAuth(tester, source: api);
        await tester.enterText(
          find.widgetWithText(TextFormField, '手机号'),
          '12345678901',
        );
        await tester.enterText(
          find.widgetWithText(TextFormField, '密码'),
          'abcdef',
        );
        await tester.tap(find.widgetWithText(FilledButton, '登录'));
        await tester.pumpAndSettle();
        Future<void> tapRoom() async {
          await tester.tap(find.text(api.title));
          await tester.pumpAndSettle();
        }

        Future<void> dismissBan() async {
          expect(find.text('${api.label}已封禁'), findsOneWidget);
          expect(find.text('消息 100'), findsNothing);
          await tester.tap(find.widgetWithText(TextButton, '确定'));
          await tester.pumpAndSettle();
        }

        await tapRoom();
        expect(api.detailReads, 0);
        api.listedBan = false;
        api.denied = true;
        await dismissBan();
        await tapRoom();
        expect(api.detailReads, 1);
        expect(api.historyCursors, isEmpty);
        expect(api.cachedHistoryReads, 0);
        api.denied = false;
        api.paused = true;
        await dismissBan();
        await tapRoom();
        expect(find.text('此${api.label}已暂停发布'), findsOneWidget);
        expect(find.text('消息 100'), findsOneWidget);
        expect(find.widgetWithText(TextField, '输入消息'), findsNothing);

        // A new denial while viewing details also closes the underlying timeline.
        api.denied = true;
        await tester.tap(find.byTooltip(kind == 'CHANNEL' ? '频道资料' : '群资料'));
        await tester.pumpAndSettle();
        await dismissBan();
        expect(find.text(api.title), findsOneWidget);
      },
    );
  }

  testWidgets(
    'offline room entry requires the node even with an old cloud cache',
    (tester) async {
      final api = _OfflineRoomApi();
      await openAuth(tester, source: api);
      await tester.enterText(
        find.widgetWithText(TextFormField, '手机号'),
        '12345678901',
      );
      await tester.enterText(
        find.widgetWithText(TextFormField, '密码'),
        'abcdef',
      );
      await tester.tap(find.widgetWithText(FilledButton, '登录'));
      await tester.pumpAndSettle();
      for (final type in ['GROUP', 'CHANNEL']) {
        await tester.tap(find.byKey(ValueKey(type)));
        await tester.pumpAndSettle();
        expect(find.text('无法连接节点确认此会话的状态，请联网后重试。'), findsOneWidget);
        expect(find.byKey(ValueKey(type)), findsOneWidget);
        expect(api.cacheReads, isEmpty);
        expect(api.historyReads, isEmpty);
        await tester.pump(const Duration(seconds: 5));
        await tester.pumpAndSettle();
      }
      await tester.tap(find.text('原已封禁'));
      await tester.pumpAndSettle();
      expect(find.text('群组已封禁'), findsOneWidget);
      await tester.tap(find.widgetWithText(TextButton, '确定'));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('direct')));
      await tester.pumpAndSettle();
      expect(find.text('本地消息 direct'), findsOneWidget);
      expect(api.cacheReads, ['direct']);
      expect(api.historyReads, ['direct']);
    },
  );

  testWidgets('online ban immediately closes an open group with its history', (
    tester,
  ) async {
    final api = _LiveRoomApi();
    await openAuth(tester, source: api);
    await tester.enterText(
      find.widgetWithText(TextFormField, '手机号'),
      '12345678901',
    );
    await tester.enterText(find.widgetWithText(TextFormField, '密码'), 'abcdef');
    await tester.tap(find.widgetWithText(FilledButton, '登录'));
    await tester.pumpAndSettle();
    await tester.tap(find.text(api.title));
    await tester.pumpAndSettle();
    expect(find.text('消息 100'), findsOneWidget);
    api.listedBan = true;
    api.changes.complete({
      'next_cursor': 'ban',
      'has_more': false,
      'items': [
        {
          'event_id': 'one',
          'event': 'group.updated',
          'data': {'group_id': 'grp_demo', 'banned': true, 'visible': true},
        },
      ],
    });
    await tester.pump(const Duration(milliseconds: 400));
    await tester.pumpAndSettle();
    expect(find.text('群组已封禁'), findsOneWidget);
    expect(find.text('消息 100'), findsNothing);
    await tester.tap(find.widgetWithText(TextButton, '确定'));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('conv_grp')), findsOneWidget);
    await tester.pumpWidget(const SizedBox());
    await tester.pumpAndSettle();
  });

  testWidgets(
    'a banned discussion link never opens and leaves its channel readable',
    (tester) async {
      final api = _DiscussionBanApi();
      await openAuth(tester, source: api);
      await tester.enterText(
        find.widgetWithText(TextFormField, '手机号'),
        '12345678901',
      );
      await tester.enterText(
        find.widgetWithText(TextFormField, '密码'),
        'abcdef',
      );
      await tester.tap(find.widgetWithText(FilledButton, '登录'));
      await tester.pumpAndSettle();
      await tester.tap(find.text(api.title));
      await tester.pumpAndSettle();
      api.offline = true;
      for (final stale in [true, false]) {
        api.stale = stale;
        await tester.tap(find.text('评论').hitTestable().first);
        await tester.pumpAndSettle();
        expect(find.text('无法连接节点确认此会话的状态，请联网后重试。'), findsOneWidget);
        expect(find.text('消息 100'), findsOneWidget);
        expect(api.historyCursors, [null]);
        await tester.pump(const Duration(seconds: 5));
        await tester.pumpAndSettle();
      }
      api.offline = false;
      for (final stale in [true, false]) {
        api.stale = stale;
        await tester.tap(find.text('评论').hitTestable().first);
        await tester.pumpAndSettle();
        expect(find.text('群组已封禁'), findsOneWidget);
        expect(api.historyCursors, [null]);
        await tester.tap(find.widgetWithText(TextButton, '确定'));
        await tester.pumpAndSettle();
        expect(find.text('消息 100'), findsOneWidget);
      }
    },
  );

  testWidgets('paused channel owner reads history without a publish composer', (
    tester,
  ) async {
    await openAuth(tester, source: _ChannelApi(paused: true));
    await tester.enterText(
      find.widgetWithText(TextFormField, '手机号'),
      '12345678901',
    );
    await tester.enterText(find.widgetWithText(TextFormField, '密码'), 'abcdef');
    await tester.tap(find.widgetWithText(FilledButton, '登录'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('发布频道'));
    await tester.pumpAndSettle();
    expect(find.text('此频道已暂停发布'), findsOneWidget);
    expect(find.text('消息 100'), findsOneWidget);
    expect(find.widgetWithText(TextField, '输入消息'), findsNothing);
    await tester.tap(find.byTooltip('频道资料'));
    await tester.pumpAndSettle();
    await tester.binding.handlePopRoute();
    await tester.pumpAndSettle();
    expect(find.text('此频道已暂停发布'), findsOneWidget);
    expect(find.widgetWithText(TextField, '输入消息'), findsNothing);
  });

  testWidgets(
    'group owner can invite from a later contacts page in a narrow dark window',
    (tester) async {
      final api = _GroupManagementApi();
      await openGroupDetails(tester, api, narrowDark: true);
      final identity = find.text('你的身份：群主');
      expect(identity, findsOneWidget);
      expect(Theme.of(tester.element(identity)).brightness, Brightness.dark);
      expect(find.text(_GroupManagementApi.longGroupName), findsOneWidget);
      final menu = find.byTooltip('群成员操作');
      await tester.scrollUntilVisible(menu, 160);
      await tester.tap(menu);
      await tester.pumpAndSettle();
      expect(find.text('任命管理员'), findsOneWidget);
      expect(find.text('转让群主'), findsOneWidget);
      await tester.binding.handlePopRoute();
      await tester.pumpAndSettle();

      final invite = find.text('邀请好友');
      await tester.ensureVisible(invite);
      await tester.tap(invite);
      await tester.pumpAndSettle();
      final dialog = find.byType(AlertDialog);
      Finder inDialog(Finder matching) =>
          find.descendant(of: dialog, matching: matching);
      final current = inDialog(find.widgetWithText(ListTile, 'GroupMember'));
      expect(tester.widget<ListTile>(current).enabled, isFalse);
      final more = inDialog(find.text('加载更多'));
      await tester.ensureVisible(more);
      await tester.tap(more);
      await tester.pumpAndSettle();
      expect(api.inviteContactCursors, [null, 'invite_contacts_tail']);
      expect(inDialog(find.text('FirstContact')), findsOneWidget);
      final later = inDialog(find.text('LaterContact'));
      await tester.ensureVisible(later);
      await tester.tap(later);
      await tester.pumpAndSettle();
      expect(api.invitedUser, 'usr_later');
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'a legacy group owner can independently change download and share permissions',
    (tester) async {
      final api = _GroupManagementApi();
      await openGroupDetails(tester, api);
      for (final title in ['允许下载媒体', '允许分享至个人', '允许分享至群组', '允许分享至频道']) {
        final choice = find.text(title);
        await tester.scrollUntilVisible(choice, 160);
        await tester.tap(choice);
        await tester.pumpAndSettle();
      }
      expect(api.mediaSettings, {
        'media_allow_download': false,
        'media_share_targets': [],
      });
    },
  );

  testWidgets('group admin can remove a member without owner-only controls', (
    tester,
  ) async {
    await openGroupDetails(tester, _GroupManagementApi(role: 'ADMIN'));
    expect(find.text('你的身份：管理员'), findsOneWidget);
    final menu = find.byTooltip('群成员操作');
    await tester.scrollUntilVisible(menu, 160);
    expect(menu, findsOneWidget);
    await tester.tap(menu);
    await tester.pumpAndSettle();
    expect(find.text('移除成员'), findsOneWidget);
    expect(find.text('任命管理员'), findsNothing);
    expect(find.text('取消管理员'), findsNothing);
    expect(find.text('转让群主'), findsNothing);
  });

  testWidgets(
    'creates a key-pending group, invites a contact and gates report evidence on consent',
    (tester) async {
      final api = _GroupApi();
      await openAuth(tester, source: api);
      await tester.enterText(
        find.widgetWithText(TextFormField, '手机号'),
        '12345678901',
      );
      await tester.enterText(
        find.widgetWithText(TextFormField, '密码'),
        'abcdef',
      );
      await tester.tap(find.widgetWithText(FilledButton, '登录'));
      await tester.pumpAndSettle();
      await tester.tap(find.byTooltip('发起会话'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('新建群聊'));
      await tester.pumpAndSettle();
      await tester.enterText(find.widgetWithText(TextField, '群名称'), '项目讨论群');
      await tester.pump();
      await tester.tap(find.text('创建'));
      await tester.pumpAndSettle();
      expect(find.text('项目讨论群'), findsOneWidget);
      expect(find.textContaining('正在等待群密钥'), findsOneWidget);
      expect(find.byType(TextField), findsNothing);
      await tester.tap(find.text('邀请好友'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('邀请测试好友'));
      await tester.pumpAndSettle();
      expect(api.invitedUser, 'usr_friend');
      await tester.tap(find.byTooltip('举报群聊'));
      await tester.pumpAndSettle();
      await tester.enterText(find.widgetWithText(TextField, '举报原因'), '测试原因');
      await tester.pump();
      expect(find.text('证据预览，可编辑'), findsNothing);
      await tester.tap(find.text('提交举报'));
      await tester.pumpAndSettle();
      expect(api.reports, [null]);
      expect(
        find.byWidgetPredicate(
          (widget) => widget is SelectableText && widget.data == 'rpt_id',
        ),
        findsOneWidget,
      );
      await tester.tap(find.text('关闭'));
      await tester.pumpAndSettle();
      await tester.tap(find.byTooltip('举报群聊'));
      await tester.pumpAndSettle();
      await tester.enterText(find.widgetWithText(TextField, '举报原因'), '另一个原因');
      await tester.tap(find.byType(CheckboxListTile));
      await tester.pumpAndSettle();
      await tester.enterText(
        find.widgetWithText(TextField, '证据预览，可编辑'),
        '已预览并授权的证据',
      );
      await tester.pump();
      await tester.tap(find.text('提交举报'));
      await tester.pumpAndSettle();
      expect(api.reports, [null, '已预览并授权的证据']);
    },
  );
}
