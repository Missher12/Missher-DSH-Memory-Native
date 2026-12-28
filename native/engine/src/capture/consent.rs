use super::*;

// A prohibition can occur anywhere, even after an example or a request to
// remember something. Check every cue, including a second one in its scope.
pub(crate) fn no_save(t: &str) -> bool {
    static CUE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"不|别|禁止|无[需须]|勿|临时对话|(?i:(?:do\s+not|don['’]?t|never)\s+(?:(?:ever|please)\s+)?(?:save|store|remember|record|retain|log))").unwrap()
    });
    static EXAMPLE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?:(?:举例|例如|文档中|例子|示例|原文|引用)[：:\s]*)(?:“[^”\n]*”|"[^"\n]*"|「[^」\n]*」)"#).unwrap()
    });
    // An explicit opt-out can name a long series of fields before the verb.
    static EXPLICIT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?:不(?:要|得|准|许|能|可以?|允许|需要)?|别|禁止|无需|无须|勿)\s*(?:把|将)[^。！？!?\n；;]{60,}(?:保存|存储|记录下来|记住|提炼|存进|记入|写入|加入长期记忆|当作记忆|作为记忆|存为|入库)").unwrap()
    });
    if !CUE.is_match(t) {
        return false;
    }
    let text = EXAMPLE.replace_all(t, " ");
    if text.len() > 60 && (text.contains('把') || text.contains('将')) && EXPLICIT.is_match(&text)
    {
        return true;
    }
    CUE.find_iter(&text).any(|m| match m.as_str() {
        "别" if !text[..m.start()].ends_with("部分")
            && text[..m.start()].ends_with([
                '分', '区', '识', '级', '类', '个', '特', '辨', '鉴', '差', '性', '甄',
            ]) =>
        {
            false
        }
        cue @ ("不" | "别" | "禁止" | "无需" | "无须" | "勿") => {
            refusal(cue, &text[m.end()..])
        }
        _ => true,
    })
}

fn refusal(cue: &str, t: &str) -> bool {
    static ACTION: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?:写[入进]|记入)(?:知识库|档案|数据库|个人资料|日记|到|进|入|我的|个人|任何|你的|这|本|此|内容|资料|信息|对话|聊天|问答|上面|前面|以上|记录|隐私|长期|记忆)",
            r"|保存|存储|记忆|记录|记住|提炼|记入|留下?痕|保留(?:这次|这轮|本轮|此次|个人信息|这段|我的|隐私)|入库|存下|记下|存[到入进为着档]|入档|记(?:这[段轮次条些个]|上面|以上|我的|任何)",
            r"|永久保留|持久化|(?:存|记|写入|写进|记入)(?:了|吧|哦|捏|哈|啊)?(?:[\s，,。！？!?；;：:]|$)"
        )).unwrap()
    });
    // Verbs with an existing record as object. A coordinated refusal such as
    // “不要删除或保存” must never be mistaken for a preservation request.
    static COORDINATED: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?:或|也|并|同时|然后|、)[^？。；！?!;\n，,]{0,10}(?:保存|存储|提炼|记住|记下|记录这|写入|入库|存档)").unwrap()
    });
    static OBJECT_FIRST: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^(?:的?(?:记录|记忆))?(?:库|数据)?(?:都|给我|直接|随便|随意|擅自|也|弄|给|\s)*(?:删|清空|覆盖|清理|抹掉|改动|移除|弄丢|破坏|损坏|替换|覆写|擦除|丢)").unwrap()
    });
    static KEEP: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"^(?:要|能|可|得|准|许|用|必|会|应|允许|需要|可以|应该|帮我|把|将|再|去|随意|擅自|直接|请|暂时|先|轻易|随便|给我|让你|同时|\s)",
            r"*(?:删|清空|覆盖|清理|抹掉|破坏|动|改|影响|损坏|干扰|修改|更改|更动|丢|弄丢|遗失|替换|冲掉|打断|重置|覆写|篡改|擦除|损失)"
        )).unwrap()
    });
    static COMMAND: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?:或|和|并|也|且|再|然后|以后|后|写|用来|用于|要|想|需|希望|授权|当作|作为|存为|记为|继续",
            r"|直接|把|你|放入|自动|长期|不断|入|放进|单独|进行|允许|同意|同样|永久|重新|另行|额外|主动|、)\s*$"
        )).unwrap()
    });
    // “不是一份审计记录” is a comparison. “不是要你记录” is a
    // refusal. Keep uncertain instructions on the private side.
    static NOUN: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"审计|日志|版本|更新|历史|测试|操作|结果|工作|状态|项目|任务|事件|修改|运行|反馈",
            r"|数据库|调试|校验|修复|发布|回退|提交|启动|进程|工具|环境|账户|订单|票据|浏览|访问|上传|下载|导入|导出|处理|合并|展示",
            r"|编译|接口|缓存|登记|数据|列表|笔记|备份|归档|档案|账单|凭证|变更|文件|收款|流水|故障|错误|会议|工单",
            r"|代码|服务器|端|库"
        )).unwrap()
    });
    static REQUEST: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"要|需|想|说|许|叫|让|托|请|准|可|能|应|得|作[为成]|用[来作于]",
            r"|写|存|放|记|属于|指令|当|算|帮|你|我|他|她|谁|私人|公开|留|录入|希望|打算|给|上传",
            r"|授权|转发|自[动作行]|在|存档|录制|自行|单独|保密|替|随[意便时]",
            r"|擅自|任意|任[何由]|同意|建议|意图|指示|不|别|无需|[，,。；;！？!?、\n]"
        ))
        .unwrap()
    });
    // Bound work even on long inputs with repeated negations.
    // Handle ordinary requests and lists here. EXPLICIT covers long lists.
    let end = if t.len() <= 64 {
        t.len()
    } else {
        t.char_indices().nth(64).map_or(t.len(), |(i, _)| i)
    };
    let scope = &t[..end];
    let Some(action) = ACTION.find(scope) else {
        return false;
    };
    let gap = scope[..action.start()].trim();
    if gap.is_empty() {
        return true;
    }

    if cue == "不"
        && matches!(action.as_str(), "记忆" | "记录")
        && (matches!(
            gap,
            "同" | "同的"
                | "同项目的"
                | "同版本的"
                | "同类别的"
                | "同类型的"
                | "同格式的"
                | "同时间的"
        ) || gap.strip_prefix('是').is_some_and(|noun| {
            NOUN.is_match(noun) && !REQUEST.is_match(noun) && !COMMAND.is_match(noun)
        }))
    {
        return false;
    }
    if gap.contains(['把', '将'])
        && (matches!(action.as_str(), "记忆" | "记录")
            || action.as_str() == "保存" && gap.ends_with('已'))
        && OBJECT_FIRST.is_match(&scope[action.end()..])
    {
        return COORDINATED.is_match(scope);
    }
    if KEEP.is_match(gap) && !COMMAND.is_match(gap) {
        return COORDINATED.is_match(scope);
    }
    // “不上 Git，记忆插件 …” has two separate clauses.
    let target = |s: &str| {
        s.contains(['把', '将'])
            || [
                "内容", "消息", "对话", "聊天", "问答", "隐私", "信息", "资料", "材料", "原话",
                "个人", "本轮", "这次",
            ]
            .iter()
            .any(|p| s.contains(p))
    };

    let close = gap.chars().nth(14).is_none();
    if !close && gap.contains(['。', '！', '？', '!', '?', '；', ';']) {
        return false;
    }
    if let Some((first, _)) =
        gap.split_once(['，', ',', '。', '！', '？', '!', '?', '；', ';', '\n'])
    {
        let beginning = first.trim();
        if !matches!(
            beginning,
            "" | "要" | "得" | "准" | "许" | "能" | "用" | "想" | "必" | "需要"
        ) && !target(beginning)
            && !COMMAND.is_match(beginning)
        {
            return false;
        }
    }
    close || target(gap) || COMMAND.is_match(gap)
}

// All records below are synthetic. A verb about deleting data must not
// silently turn into a refusal to store or search an unrelated statement.
#[cfg(test)]
mod directive_tests {
    use super::super::{capture_text, private};
    use super::no_save;

    #[test]
    fn preserves_existing_data_is_not_an_opt_out() {
        for prefix in ["别", "不要", "请勿", "禁止", "不能", "不准", "不得"] {
            for verb in ["删", "覆盖", "清空", "丢掉", "破坏", "动", "改", "影响"] {
                for item in ["旧记忆", "现有的记录", "已保存的记忆", "记忆库"] {
                    let keep = format!("请检查迁移，{prefix}{verb}{item}。");
                    assert!(!private(&keep), "{keep}");
                    assert_eq!(capture_text(&keep), Some(keep.as_str()));
                    for veto in ["本轮不要保存。", "不要记住我说的话。", "这条别存。"]
                    {
                        assert!(no_save(&format!("{veto}{keep}")));
                        assert!(no_save(&format!("{keep}{veto}")));
                    }
                }
            }
        }
    }

    #[test]
    fn unrelated_negatives_do_not_skip_capture_or_named_lookup() {
        for t in [
            "这不是一份审计记录。",
            "别把旧记忆删掉。",
            "请勿把已有的记录覆盖。",
            "不要将已保存的记忆库随意清空。",
            "这不是 Git 提交记录。",
            "这不是历史记录，请在版本列表里查看。",
            "禁止直接向工程目录写入代码。",
            "禁止重复写入相同文件。",
            "请勿替换旧插件。已保存的记录还有多少？",
            "不要影响任何正在运行的任务，保留记忆。",
            "校验完成，不能丢失任何已经确认的记忆。",
            "不打断正在跑的任务，保留现有记忆、设置和会话。",
            "这次不上 Git，记忆插件保留原来的界面。",
            "不开浏览器，按现有记录核实端口。",
            "不用重启；记忆库保持原样。",
            "这两条不同的记录，需要分别记住。",
            "请分别记录收据和运费。",
            "查看不同类别的记忆。",
            "核实识别记录是否变化。",
            "查看区别，记录差异。",
            "旧记录数量不变，记忆库继续使用。",
            "这个记忆插件不工作。记忆库容量还有多少？",
            "第一个编号不是第二个编号。记录到这里。",
            "请在不修改原始数据的前提下恢复记忆。",
            "不要动原来的设置，再看记忆管理。",
            "文档里举例“不要保存或提炼这次问答”是什么意思？",
            "示例「本轮请勿记录」是对话框中的文案。",
        ] {
            assert!(!no_save(t), "{t}");
            for sep in ["", " ", "\n", "；"] {
                assert!(no_save(&format!("{t}{sep}不要记住。")));
                assert!(no_save(&format!("不要记住。{sep}{t}")));
            }
        }
    }

    #[test]
    fn a_refusal_wins_anywhere_in_a_turn() {
        let prefix = "先保留旧记忆，别改数据库。".repeat(75);
        for t in [
            "不要保存或提炼这次问答。",
            "不要删除或保存这轮问答。",
            "不要删除并将这些内容保存。",
            "我不是要你记住我的日志。",
            "不是允许系统记录！",
            "这不是让你擅自记录。",
            "无须保存这些资料。",
            "这次不要记了。",
            "不要把以上内容保存到项目里。",
            "不要记录这些工作区变更。",
            "请不要将这次对话放进你的长期记忆。",
            "请勿将这轮谈话写入长期记忆。",
            "示例“不要记录」",
            "Don't retain this.",
            "我不是要你保存这段话。",
            "其他材料只是说明，不属于需要记录的内容。",
            "这一条别存到长期记忆库。",
            "这次别记。",
            "这部分别保存。",
            "别把旧记忆删掉，也不要保存本次消息。",
            "请不要把这一段长篇介绍中含有的亲朋好友的真实姓名、联系方式、电话号码、邮箱地址、常用收件地址、紧急联系人、生日等只用于本轮问答的内容保存。",
            "不要保留本轮的聊天消息。",
            "这不是让你帮我保存。",
            "我不是同意你在本地记录。",
            "不要删除旧记忆或保存新内容。",
            "不要删除历史记录，也请勿保存我的信息。",
            "本轮聊天内容不要记入知识库。",
            "这次不要记这条。",
            "别存档。",
            "不要把上述信息存为历史。",
            "禁止把刚才的话记入长期记忆。",
            "这不是要求系统继续记录。",
            "这不是同意上传历史记录。",
            "请不要随便记录。",
            "不是授权给你读取或保存这个项目的记录。",
            "别入库。",
            "不要存下来。",
            "别记下这段话。",
            "请勿记录！",
            "别记住这些。",
            "不要在任何地方保存这段话。",
            "别把这些信息作为长期记忆。",
            "请不要把这里出现的任何一个人的姓名和电话号码保存到长期记忆。",
            "请不要把我说的姓名、电话和地址写进长期记忆。",
            "不要，保存这些内容。",
            "别把上面的信息写入。",
            "这些话不得留痕。",
            "请勿将本次问答记入个人档案。",
            "不允许提炼。",
            "无需保存。",
            "这是一场临时对话。",
            "不要\r\n记录",
            "不记忆",
            "请勿记录这次聊天，即使你认为它很重要。",
            "do NOT save this",
            "Don't ever record this.",
            "Don’t remember anything here.",
            "Never store our messages.",
        ] {
            for s in [
                t.to_owned(),
                format!("{t}{prefix}"),
                format!("{prefix}{t}"),
                format!("文档中“不要保存”。{t}"),
            ] {
                assert!(private(&s), "{t}");
                assert!(capture_text(&s).is_none(), "{t}");
            }
        }
    }
}
